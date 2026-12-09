'use strict'

/**
 * Native button sender for junexbaileys.
 *
 * Drop-in replacement for `gifted-btns`: `sendButtons(sock, jid, payload, opts)`
 * and `sendInteractiveMessage(sock, jid, payload, opts)` now build a real
 * native-flow message (`nativeFlow`) with the library's own encoder, so there is
 * no second button implementation to keep in sync and no `gifted-btns`
 * dependency to install.
 *
 * Media (`image` / `video`) is supported as a header, in any form the old
 * helper took: a Buffer, `{ buffer, mimetype }`, `{ url }`, `{ stream }`, or a
 * bare file path / http(s) URL. The body goes in `caption` (plain `text` is
 * accepted and folded in), `title`/`subtitle` become the header title, and the
 * image survives even when there is no body at all.
 *
 * Accepted button rows, in the same payload shape the old helper took:
 *   { id: 'x', text: 'Label' }                          -> quick_reply
 *   { copy: 'text', text: 'Label' }                      -> cta_copy
 *   { url: 'https://…', text: 'Label' }                  -> cta_url
 *   { call: '+234…', text: 'Label' }                     -> cta_call
 *   { text: 'Menu', sections: [{ title, rows }] }        -> single_select
 *   { name: 'quick_reply', buttonParamsJson: '{…}' }     -> sent as-is
 *
 * The display text may also be given inside `buttonParamsJson.display_text`,
 * exactly as before.
 */

/** Row keys that mark an already-shaped native-flow row. */
const isRawRow = row => !!(row && typeof row === 'object' && row.name && row.buttonParamsJson)

/** Pull a display label out of a row, wherever the caller put it. */
const labelOf = row => {
	if (!row || typeof row !== 'object') return ''
	if (row.text || row.buttonText) return row.text || row.buttonText
	if (isRawRow(row)) {
		try {
			const params = JSON.parse(row.buttonParamsJson)
			return params.display_text || params.text || params.title || ''
		} catch {
			return ''
		}
	}
	return ''
}

/** Normalise one row into what junexbaileys' `nativeFlow` expects. */
const toRow = row => {
	if (isRawRow(row)) return row
	if (typeof row === 'string') return { id: row, text: row }
	if (!row || typeof row !== 'object') return null

	const text = row.text || row.buttonText || ''
	if (Array.isArray(row.sections)) return { text, sections: row.sections }
	if (row.copy != null) return { copy: row.copy, text, icon: row.icon, useWebview: row.useWebview }
	if (row.url != null) return { url: row.url, text, icon: row.icon, useWebview: row.useWebview }
	if (row.call != null) return { call: row.call, text, icon: row.icon }
	if (row.id != null) return { id: row.id, text, icon: row.icon }

	return null
}

/** Plain-text fallback so a failed button send still tells the user what to do. */
const fallbackText = (payload, rows) => {
	const body = payload.text || payload.caption || ''
	const options = rows
		.map(labelOf)
		.filter(Boolean)
		.map((label, i) => `${i + 1}. ${label}`)
		.join('\n')

	return [body, options].filter(Boolean).join('\n\n')
}

const buildContent = (payload, rows) => {
	const content = { text: payload.text || payload.caption || '' }

	if (payload.footer) content.footer = payload.footer
	if (Array.isArray(payload.mentions) && payload.mentions.length) content.mentions = payload.mentions
	if (payload.contextInfo) content.contextInfo = payload.contextInfo
	if (rows.length) content.nativeFlow = rows

	// No media header on this path, so a title would be dropped by the encoder:
	// fold it into the body instead of losing it.
	if (payload.title && !content.text.includes(payload.title)) {
		content.text = `${payload.title}\n\n${content.text}`.trim()
	}

	return content
}

/**
 * Accept every media shape a caller might pass, in the forms gifted-btns took:
 * a Buffer, `{ buffer, mimetype }`, `{ url }`, `{ stream }`, or a bare file path
 * / http(s) URL string. The encoder only understands Buffer / `{ stream }` /
 * `{ url }`, so `{ buffer }` is unwrapped and a bare string is wrapped as `url`.
 */
const normalizeUpload = media => {
	if (!media) return media
	if (Buffer.isBuffer(media)) return media
	if (typeof media === 'string') return { url: media }
	if (typeof media === 'object') {
		if (media.buffer) return media.buffer
		if ('stream' in media || 'url' in media) return media
	}
	return media
}

/**
 * Content for a media header, with the button rows attached.
 *
 * The encoder only builds an interactive header when `caption` is present and
 * `text` is not — `text` would win the body and the image would fall back to a
 * plain media message. So the body is folded into `caption`, and `text` is
 * never emitted alongside media.
 *
 *   { image, text }        -> header(image) + body(text)
 *   { image, caption }     -> same
 *   { image, title, text } -> header(image, title) + body(text)
 */
const mediaContent = (payload, rows, kind) => {
	const media = payload[kind]
	const content = { [kind]: normalizeUpload(media) }

	const mimetype = payload.mimetype || (media && typeof media === 'object' ? media.mimetype : null)
	if (mimetype) content.mimetype = mimetype
	if (payload.fileName) content.fileName = payload.fileName

	// Always emit `caption`, even empty: the encoder builds the header only when
	// the key exists, so an image with buttons but no body still keeps the image
	// as a header instead of silently dropping it.
	content.caption = payload.caption || payload.text || ''

	// Header title/subtitle are only rendered with a media header attached.
	if (payload.title) content.title = payload.title
	if (payload.subtitle) content.subtitle = payload.subtitle

	// Quoted replies, ad cards and mentions ride along on the media path too.
	if (payload.contextInfo) content.contextInfo = payload.contextInfo
	if (Array.isArray(payload.mentions) && payload.mentions.length) content.mentions = payload.mentions

	if (rows.length) content.nativeFlow = rows

	return content
}

/** No button rows: send the media (or plain text) rather than dropping the media. */
const plainContent = payload => {
	const kind = payload.image ? 'image' : payload.video ? 'video' : null
	const body = payload.caption || payload.text || ''
	if (!kind) return { text: body }

	const media = payload[kind]
	const content = { [kind]: normalizeUpload(media) }
	const mimetype = payload.mimetype || (media && typeof media === 'object' ? media.mimetype : null)
	if (mimetype) content.mimetype = mimetype
	if (payload.fileName) content.fileName = payload.fileName

	// A plain media message has no header slot, so the title joins the caption.
	const caption = [payload.title, body].filter(Boolean).join('\n\n')
	if (caption) content.caption = caption

	if (payload.contextInfo) content.contextInfo = payload.contextInfo
	if (Array.isArray(payload.mentions) && payload.mentions.length) content.mentions = payload.mentions

	return content
}

const send = async (sock, jid, payload = {}, opts = {}) => {
	const rawRows = payload.interactiveButtons || payload.buttons || []
	const rows = (Array.isArray(rawRows) ? rawRows : [rawRows]).map(toRow).filter(Boolean)

	const content = payload.image
		? mediaContent(payload, rows, 'image')
		: payload.video
			? mediaContent(payload, rows, 'video')
			: buildContent(payload, rows)

	if (rows.length && !content.nativeFlow) content.nativeFlow = rows
	if (payload.footer) content.footer = payload.footer
	if (Array.isArray(payload.mentions) && payload.mentions.length) content.mentions = payload.mentions

	try {
		if (!rows.length) {
			return await sock.sendMessage(jid, plainContent(payload), opts)
		}

		return await sock.sendMessage(jid, content, opts)
	} catch (error) {
		// Buttons are optional decoration — never lose the message itself.
		console.error(`[teddyButtons] native buttons failed (${error?.message}), sending text:`, error?.message)
		return sock.sendMessage(jid, { text: fallbackText(payload, rows) }, opts)
	}
}

/** gifted-btns `sendButtons` equivalent. */
const sendButtons = (sock, jid, payload, opts) => send(sock, jid, payload, opts)

/** gifted-btns `sendInteractiveMessage` equivalent. */
const sendInteractiveMessage = (sock, jid, payload, opts) => send(sock, jid, payload, opts)

/**
 * Id of the row the user tapped, from any button reply shape WhatsApp sends:
 * template quick reply, buttons response, list response or a native-flow reply
 * (whose params are JSON).
 */
const getButtonReplyId = msg => {
	const m = msg?.message || {}
	const fromNativeFlow = m.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson

	if (fromNativeFlow) {
		try {
			const params = typeof fromNativeFlow === 'string' ? JSON.parse(fromNativeFlow) : fromNativeFlow
			return params.id || params.selectedId || params.selected_id || null
		} catch {
			return fromNativeFlow
		}
	}

	return (
		m.buttonsResponseMessage?.selectedButtonId ||
		m.templateButtonReplyMessage?.selectedId ||
		m.listResponseMessage?.singleSelectReply?.selectedRowId ||
		null
	)
}

module.exports = { sendButtons, sendInteractiveMessage, getButtonReplyId, toRow, labelOf }
