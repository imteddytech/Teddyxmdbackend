'use strict';

// TEMPORARY debug capture for archive/unarchive. Baileys writes every outgoing and incoming
// XML node to its logger at trace level. This keeps that logger silent, except for a short
// window opened when an archive action is sent. Inside the window it records each request
// (id, xmlns, collection, version) and each reply (id, type, error), so an error reply can be
// matched to the request it answers.

const pino = require('pino');

function attrs(xml, tag) {
    const m = String(xml || '').match(new RegExp(`<${tag}\\b([^>]*)>`));
    const out = {};
    if (!m) return out;
    for (const a of m[1].matchAll(/(\w[\w-]*)=(["'])(.*?)\2/g)) out[a[1]] = a[3];
    return out;
}

// Attrs from the inside of a rendered tag: "jid='x' count='2'" -> { jid: 'x', count: '2' }.
function parseAttrs(text) {
    const out = {};
    for (const a of String(text || '').matchAll(/(\w[\w-]*)=(["'])(.*?)\2/g)) out[a[1]] = a[3];
    return out;
}

// A bot message is a wall of base64, so print its shape instead: who was addressed
// and under which cipher, plus whether the ciphertext went into a <bot> node. That
// is the difference between "the bot was never addressed" and "it refused the ask".
function botSummary(xml) {
    const text = String(xml || '');
    if (!/<message\b/.test(text) || !/@bot'/.test(text)) return null;
    const head = attrs(text, 'message');
    const nodes = [];
    let botNode = false;
    let meta = false;
    for (const line of text.split('\n')) {
        const t = line.trim();
        const to = t.match(/^<to\b([^>]*)>/);
        if (to) {
            const a = parseAttrs(to[1]);
            nodes.push({ jid: a.jid || '?', device: a.device, enc: 'none' });
            continue;
        }
        if (/^<bot\b/.test(t)) { botNode = true; nodes.push({ jid: '<bot>', device: undefined, enc: 'none' }); continue; }
        const enc = t.match(/^<enc\b([^>]*)>/);
        if (enc && nodes.length && nodes[nodes.length - 1].enc === 'none') {
            nodes[nodes.length - 1].enc = parseAttrs(enc[1]).type || 'unknown';
        }
        if (/^<meta\b/.test(t)) meta = true;
    }
    const shape = nodes.map((n) => `${n.jid}${n.device ? ':' + n.device : ''}=${n.enc}`).join(', ') || 'none';
    return `to=${head.to || '?'} type=${head.type || '-'} botNode=${botNode ? 'yes' : 'no'} meta=${meta ? 'yes' : 'no'} nodes=[${shape}]`;
}

// Compact one-line summary of a Baileys XML node, or null if it isn't an app-state/error node.
function summarize(direction, xml) {
    const iq = attrs(xml, 'iq');
    const coll = attrs(xml, 'collection');
    const errAttrs = attrs(xml, 'error');
    const errText = errAttrs.code ? `${errAttrs.code} ${errAttrs.text || ''}`.trim() : null;
    if (direction === 'out' && !/w:sync:app:state/.test(xml || '')) return null;
    if (direction === 'in' && !/w:sync:app:state/.test(xml || '') && !errText) return null;
    return { dir: direction, id: iq.id, type: iq.type, xmlns: iq.xmlns || null, collection: coll.name || null, version: coll.version || null, error: errText };
}

// TEDDY_LIB_LOG=debug makes the library's own diagnostics visible (it is silent by
// default). Without it, a bot reply that arrives but cannot be decrypted is
// dropped with only a debug line nobody can see.
const BASE_LEVEL = String(process.env.TEDDY_LIB_LOG || 'silent').toLowerCase();

function createArchiveCapture() {
    let open = false;
    let timer = null;
    const lines = [];
    const logger = pino({ level: BASE_LEVEL }, {
        write(chunk) {
            try {
                const rec = JSON.parse(chunk);
                if (rec.msg !== 'xml send' && rec.msg !== 'recv xml') {
                    if (BASE_LEVEL !== 'silent') {
                        const extra = rec.err || rec.reason || rec.ackErr || '';
                        console.log(`[ lib ] ${rec.msg}${extra ? ' :: ' + JSON.stringify(extra).slice(0, 240) : ''}`);
                    }
                    return;
                }
                if (!open) return;
                // No filters: every outgoing and incoming node in the window, in full.
                const dir = rec.msg === 'xml send' ? 'OUT' : 'IN';
                console.log(`[archive-capture ${dir}] ${rec.xml}`);
                if (dir === 'OUT') {
                    const shape = botSummary(rec.xml);
                    if (shape) console.log(`[ BOT ] OUT ${shape}`);
                }
            } catch (_) {}
        },
    });
    function start(ms = 120000, log = console.log) {
        open = true;
        logger.level = 'trace';
        log(`[archive-capture] window open for ${Math.round(ms / 1000)}s`);
        clearTimeout(timer);
        timer = setTimeout(() => { open = false; logger.level = BASE_LEVEL; log('[archive-capture] window closed'); }, ms);
        if (timer.unref) timer.unref();
    }
    return { logger, start, lines };
}

module.exports = { createArchiveCapture, summarize, attrs, botSummary };
