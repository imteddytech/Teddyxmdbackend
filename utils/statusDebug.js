'use strict'

/**
 * Full-trace logging for the status automations (auto-view / auto-react).
 *
 * Every status that reaches the bot is described here — including the ones the
 * automation throws away — so a log from a normal account can be compared line
 * for line with a log from a business account.
 *
 * Off by default. Turn it on with STATUS_DEBUG in the panel environment:
 *   STATUS_DEBUG=trace  -> one block per status, with the decision flow
 *   STATUS_DEBUG=full   -> the same plus the raw key/message JSON
 *   STATUS_DEBUG=1|true|on|yes -> same as trace
 * Anything else (unset, 0, false, no, off) keeps it silent.
 *
 * Nothing here changes behaviour: it only reads and prints.
 */

const RAW = String(process.env.STATUS_DEBUG ?? '').trim().toLowerCase()
const FLAG_ON = RAW === '1' || RAW === 'true' || RAW === 'yes' || RAW === 'on' || RAW === 'trace'
const FULL = RAW === 'full' || RAW === '2' || RAW === 'trace-full'

const ENABLED = FLAG_ON || FULL
const MAX_IDS = 8

const BARE = value => String(value || '').split(':')[0].split('@')[0]

const shortJid = value => {
	if (!value || value === '-') return '-'
	const raw = String(value)
	const [user, domain] = [raw.split('@')[0], raw.split('@')[1]]
	const device = user.includes(':') ? ':' + user.split(':')[1] : ''
	const head = user.split(':')[0]
	return `${head.length > 14 ? head.slice(0, 8) + '…' + head.slice(-4) : head}${device}@${domain || '?'}`
}

const secs = value => {
	if (value == null) return null
	const n = typeof value === 'object' && typeof value.toNumber === 'function' ? value.toNumber() : Number(value)
	return Number.isFinite(n) ? n : null
}

const describeAge = ts => {
	const n = secs(ts)
	if (n == null || n <= 0) return 'timestamp=missing'
	const ageMs = Date.now() - n * 1000
	const ageSec = Math.round(ageMs / 1000)
	return `timestamp=${new Date(n * 1000).toISOString()} age=${ageSec}s`
}

/** Which wrapper / content keys a message carries, however deeply nested. */
const messageShape = (message, depth = 0) => {
	if (!message || typeof message !== 'object' || depth > 2) return []
	const keys = Object.keys(message)
	const out = []
	for (const key of keys) {
		const value = message[key]
		if (value && typeof value === 'object' && !Buffer.isBuffer(value) && keys.length === 1) {
			const inner = messageShape(value, depth + 1)
			if (inner.length) {
				out.push(`${key}{${inner.join(',')}}`)
				continue
			}
		}
		out.push(key)
	}

	return out
}

/** Everything the automation looks at, in one object. */
const describeStatus = (msg, extra = {}) => {
	const key = msg?.key || {}
	const message = msg?.message || null

	const description = {
		id: key.id || '-',
		remoteJid: key.remoteJid || '-',
		fromMe: !!key.fromMe,
		participant: key.participant || null,
		participantAlt: key.participantAlt || null,
		participantPn: key.participantPn || null,
		remoteJidAlt: key.remoteJidAlt || null,
		remotePn: key.remotePn || null,
		senderPn: key.senderPn || null,
		senderRemoteJidAlt: key.senderRemoteJidAlt || null,
		pushName: msg?.pushName || key.pushName || null,
		stubType: msg?.messageStubType ?? null,
		stubParams: msg?.messageStubParameters ?? null,
		verifiedBizName: msg?.verifiedBizName || message?.extendedTextMessage?.contextInfo?.verifiedBizName || null,
		shape: messageShape(message),
		hasProtocol: !!message?.protocolMessage,
		viewOnce: !!(message?.viewOnceMessage || message?.viewOnceMessageV2 || message?.viewOnceMessageV2Extension),
		statusAttribution: message?.extendedTextMessage?.contextInfo?.statusAttributionType
			|| message?.imageMessage?.contextInfo?.statusAttributionType
			|| message?.videoMessage?.contextInfo?.statusAttributionType
			|| null,
		age: describeAge(msg?.messageTimestamp),
		...extra
	}

	description.participantDomain = (() => {
		const p = String(description.participant || '')
		if (!p) return 'none'
		if (p.endsWith('@lid')) return 'lid'
		if (p.endsWith('@hosted.lid')) return 'hosted.lid'
		if (p.endsWith('@hosted')) return 'hosted'
		if (p.endsWith('@s.whatsapp.net')) return 'pn'
		return p.split('@')[1] || 'unknown'
	})()

	return description
}

const line = text => console.log(`[STATUS-DBG] ${text}`)

const enabled = () => ENABLED

/** One status, one block. `stage` names where we are in the decision flow. */
const trace = (stage, msg, extra = {}) => {
	if (!ENABLED) return
	const d = describeStatus(msg, extra)
	const head = [
		`stage=${stage}`,
		`id=${d.id}`,
		`from=${shortJid(d.remoteJid)}`,
		`author=${shortJid(d.participant)} (${d.participantDomain})`,
		`fromMe=${d.fromMe}`,
		`shape=${d.shape.join('+') || 'none'}`,
		`${d.age}`
	].join(' ')

	line(head)
	line(
		`    key: participantAlt=${shortJid(d.participantAlt)} participantPn=${shortJid(d.participantPn)} ` +
			`remoteJidAlt=${shortJid(d.remoteJidAlt)} remotePn=${shortJid(d.remotePn)} ` +
			`senderPn=${shortJid(d.senderPn)} senderRemoteJidAlt=${shortJid(d.senderRemoteJidAlt)}`
	)
	line(
		`    meta: pushName=${JSON.stringify(d.pushName)} stub=${d.stubType ?? 'none'} ` +
			`protocol=${d.hasProtocol} viewOnce=${d.viewOnce} biz=${JSON.stringify(d.verifiedBizName)} ` +
			`attribution=${d.statusAttribution || 'none'}`
	)

	for (const [k, v] of Object.entries(extra)) {
		if (v === undefined) continue
		const text = typeof v === 'object' ? JSON.stringify(v) : String(v)
		line(`    ${k}: ${text}`)
	}

	if (FULL) {
		line(`    raw: ${dumpRaw(msg)}`)
	}
}

/** A decision the automation took (or refused to take). */
const decision = (what, verdict, reason, detail) => {
	if (!ENABLED) return
	const parts = [`decision=${what}`, `verdict=${verdict}`]
	if (reason) parts.push(`reason=${reason}`)
	line(`${parts.join(' ')}${detail ? ' :: ' + detail : ''}`)
}

const dumpRaw = msg => {
	try {
		const key = msg?.key || {}
		const payload = {
			key: {
				remoteJid: key.remoteJid,
				id: key.id,
				participant: key.participant,
				participantAlt: key.participantAlt,
				participantPn: key.participantPn,
				remoteJidAlt: key.remoteJidAlt,
				remotePn: key.remotePn,
				senderPn: key.senderPn,
				fromMe: key.fromMe
			},
			pushName: msg?.pushName,
			messageTimestamp: secs(msg?.messageTimestamp),
			messageStubType: msg?.messageStubType,
			shape: messageShape(msg?.message),
			message: msg?.message || null
		}

		const json = JSON.stringify(payload, (_k, v) => {
			if (typeof v === 'long' || typeof v === 'bigint') return String(v)
			if (v && typeof v === 'object' && v.type === 'Buffer' && Array.isArray(v.data)) return `<buffer ${v.data.length}b>`
			if (typeof v === 'string' && v.length > 160) return v.slice(0, 160) + '…'
			return v
		})

		return json.length > 1800 ? json.slice(0, 1800) + '…' : json
	} catch (error) {
		return `<unserialisable: ${error.message}>`
	}
}

/** Batch header: what arrived and how WhatsApp labelled it. */
const batch = (type, messages) => {
	if (!ENABLED) return
	const statuses = messages.filter(m => m?.key?.remoteJid === 'status@broadcast')
	const ids = statuses.slice(0, MAX_IDS).map(m => m.key.id).join(', ')
	line(
		`batch type=${type} total=${messages.length} statuses=${statuses.length}` +
			(statuses.length ? ` ids=[${ids}${statuses.length > MAX_IDS ? ',…' : ''}]` : '')
	)
}

/** Settings snapshot, printed once per status so the log is self-contained. */
const settings = state => {
	if (!ENABLED) return
	line(`    settings: ${JSON.stringify(state)}`)
}

/** Fired once when the connection opens, so every log proves the wiring. */
const armed = state => {
	if (!ENABLED) return
	console.log(
		`[STATUS-DBG] armed: view=${state.view} react=${state.react} ` +
			`groupView=${state.groupView} groupReact=${state.groupReact} ` +
			`stealth=${state.stealth} mode=${RAW}`
	)
}

module.exports = {
	enabled,
	trace,
	decision,
	batch,
	settings,
	armed,
	dumpRaw,
	describeStatus,
	messageShape,
	shortJid
}
