const { downloadContentFromMessage } = require('@whiskeysockets/baileys');
const database = require('../../database');
const { unwrapMessage, getMessageContextInfo, isViewOnceMessage } = require('../../utils/viewOnce/viewOnce');

const MODE_KEY = 'saveStatusMode';
const SAVE_STATUS_MODES = new Set(['all', 'private', 'on', 'off']);
const inFlightTriggers = new Set();
const completedTriggers = new Map();
const TRIGGER_DEDUPE_MS = 10 * 60 * 1000;

const SAVE_TRIGGERS = [
    /\b(save|send|forward|please|kindly|share|copy|download)\b/i,
];

// ─────────────────────────────────────────────
//  Reply box helper
// ─────────────────────────────────────────────
const BAR = '━━━━━━━━━━━━━━━━━━━━';

function box(title, lines = []) {
    return [
        `╭${BAR}`,
        `┃ ◈ *${title}*`,
        `┣${BAR}`,
        ...lines.map(l => `┃ ${l}`),
        `╰${BAR}`,
    ].join('\n');
}

function getPrefix() {
    return database.getBotSetting('prefix') || '.';
}

function isSaveTrigger(text) {
    if (!text || !text.trim()) return false;
    return SAVE_TRIGGERS.some(re => re.test(text.trim()));
}

function getBotSelfJid(sock) {
    const raw = sock?.user?.id;
    if (!raw) return null;
    const user = raw.split(':')[0].split('@')[0];
    return `${user}@s.whatsapp.net`;
}

async function downloadStatus(statusMsg) {
    const content = unwrapMessage(statusMsg);

    const mediaMap = {
        imageMessage:    'image',
        videoMessage:    'video',
        audioMessage:    'audio',
        stickerMessage:  'sticker',
        documentMessage: 'document',
    };

    for (const [key, type] of Object.entries(mediaMap)) {
        if (!content[key]) continue;
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const stream = await downloadContentFromMessage(content[key], type);
                const chunks = [];
                for await (const chunk of stream) chunks.push(chunk);
                const buffer = Buffer.concat(chunks);
                if (!buffer.length) throw new Error('Empty status media download');
                return {
                    buffer,
                    type,
                    mime:    content[key].mimetype || '',
                    caption: content[key].caption  || '',
                    ext: { image: '.jpg', video: '.mp4', audio: '.mp3', sticker: '.webp', document: '.bin' }[type] || '.bin',
                };
            } catch (_) {
                if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 150));
            }
        }
    }

    const text = content.conversation || content.extendedTextMessage?.text || '';

    if (text) return { type: 'text', text };

    return null;
}

async function sendSavedStatus(sock, chatId, media) {
    if (!media) {
        return sock.sendMessage(chatId, {
            text: box('SAVE STATUS', [
                '✘ Could not download status.',
                '• It may have expired.',
            ]),
        }).catch(() => {});
    }

    if (media.type === 'text') {
        await sock.sendMessage(chatId, { text: media.text });
        return;
    }

    const caption = media.caption || undefined;

    if (media.type === 'image') {
        await sock.sendMessage(chatId, { image: media.buffer, caption });
    } else if (media.type === 'video') {
        await sock.sendMessage(chatId, { video: media.buffer, caption, gifPlayback: false });
    } else if (media.type === 'audio') {
        await sock.sendMessage(chatId, { audio: media.buffer, mimetype: media.mime || 'audio/mp4', ptt: false });
    } else if (media.type === 'sticker') {
        await sock.sendMessage(chatId, { sticker: media.buffer });
    } else {
        await sock.sendMessage(chatId, {
            document: media.buffer,
            mimetype: media.mime || 'application/octet-stream',
            fileName: `status${media.ext}`,
            caption
        });
    }
}

async function forwardToSelf(sock, selfJid, media) {
    if (!selfJid || !media || (media.buffer && media.buffer.length === 0)) return false;
    try {
        await sendSavedStatus(sock, selfJid, media);
        return true;
    } catch (_) {}
    return false;
}

function getSaveStatusMode() {
    const stored = String(database.getBotSetting(MODE_KEY) || 'on').trim().toLowerCase();
    return SAVE_STATUS_MODES.has(stored) ? stored : 'on';
}

function hasReplyPayload(content) {
    return !!content && Object.keys(content).some((key) => !['messageContextInfo'].includes(key));
}

function getStatusReplyInfo(msg) {
    const content = unwrapMessage(msg?.message);
    const context = getMessageContextInfo(msg?.message);
    if (context?.remoteJid === 'status@broadcast') return { content, context };

    // A native WhatsApp status reaction is a reactionMessage whose key points
    // to the status, not a normal contextInfo/quotedMessage reply.
    const reactionKey = content?.reactionMessage?.key;
    if (reactionKey?.remoteJid === 'status@broadcast' && reactionKey.id) {
        return {
            content,
            context: {
                remoteJid: reactionKey.remoteJid,
                stanzaId: reactionKey.id,
                participant: reactionKey.participant,
                remoteJidAlt: reactionKey.remoteJidAlt,
                quotedMessage: null,
            },
        };
    }
    return null;
}

function shouldAllowStatusReply(msg) {
    const mode = getSaveStatusMode();
    return (mode === 'all' || mode === 'private') && !!getStatusReplyInfo(msg);
}

async function handleStatusReply(sock, msg) {
    try {
        const remoteJid = msg.key?.remoteJid || '';
        const from = remoteJid === 'status@broadcast'
            ? (msg.key?.participant || msg.key?.remoteJidAlt || '')
            : (remoteJid.endsWith('@lid') && msg.key?.remoteJidAlt ? msg.key.remoteJidAlt : remoteJid);
        if (!from.endsWith('@s.whatsapp.net') && !from.endsWith('@lid')) return false;

        const statusReply = getStatusReplyInfo(msg);
        if (!statusReply) return false;
        const { content, context: ctx } = statusReply;

        const mode = getSaveStatusMode();
        if (mode === 'off') return false;

        const text = content.reactionMessage?.text || content.conversation || content.extendedTextMessage?.text || '';
        const isRequestReply = isSaveTrigger(text);
        if (mode === 'on' ? !isRequestReply : !hasReplyPayload(content)) return false;

        let quotedMsg = ctx.quotedMessage;
        let storedOriginal = null;
        if (ctx.stanzaId) {
            const key = {
                remoteJid: ctx.remoteJid,
                remoteJidAlt: ctx.remoteJidAlt || msg.key?.remoteJidAlt,
                participant: ctx.participant,
                id: ctx.stanzaId,
            };
            storedOriginal = sock?.botStore?.getMessageForKey?.(key)?.message || null;
        }
        quotedMsg ||= storedOriginal;
        if (!quotedMsg) return false;
        // View-once status recovery is handled by the shared reveal flow after
        // this status-save hook returns false to the main message handler.
        if (isViewOnceMessage(quotedMsg) || isViewOnceMessage(storedOriginal)) return false;

        const triggerId = msg.key?.id;
        const dedupeKey = triggerId ? `${from}\u0000${triggerId}` : null;
        const now = Date.now();
        for (const [key, completedAt] of completedTriggers) {
            if (now - completedAt >= TRIGGER_DEDUPE_MS) completedTriggers.delete(key);
        }
        if (dedupeKey && (inFlightTriggers.has(dedupeKey) || completedTriggers.has(dedupeKey))) return true;
        if (dedupeKey) inFlightTriggers.add(dedupeKey);

        try {
            const media = await downloadStatus(quotedMsg);
            if (!media || (media.buffer && media.buffer.length === 0)) return false;
            const destination = mode === 'private' ? getBotSelfJid(sock) : from;
            if (!destination) return false;
            await sendSavedStatus(sock, destination, media);

            if (dedupeKey) {
                completedTriggers.set(dedupeKey, Date.now());
                while (completedTriggers.size > 500) {
                    completedTriggers.delete(completedTriggers.keys().next().value);
                }
            }
            if (mode !== 'private') {
                await sock.sendMessage(from, { react: { text: '💾', key: msg.key } }).catch(() => {});
            }
            return true;
        } finally {
            if (dedupeKey) inFlightTriggers.delete(dedupeKey);
        }
    } catch (_) {
        return false;
    }
}

module.exports = {
    name: 'savestatus',
    aliases: ['save', 'savest', 'dlstatus'],
    category: 'owner',
    description: 'Configure status auto-saving: all, private, on (default), or off',
    usage: '.savestatus <all | private | on | off>',
    ownerOnly: false,

    isSaveTrigger,
    shouldAllowStatusReply,
    handleStatusReply,

    async execute(sock, msg, args, extra) {
        try {
            const chatId = extra.from;
            const prefix = getPrefix();
            const option = String(args[0] || '').trim().toLowerCase();

            if (option) {
                if (!SAVE_STATUS_MODES.has(option)) {
                    return extra.reply(box('SAVE STATUS', [
                        `✘ Usage: *${prefix}savestatus <all | private | on | off>*`,
                    ]));
                }
                if (!extra.isOwner && !extra.isSudo) {
                    return extra.reply(box('SAVE STATUS', [
                        '✘ Only the owner or a sudo user can change this.',
                    ]));
                }
                database.setBotSetting(MODE_KEY, option);
                const descriptions = {
                    all: 'Any status reply (emoji, sticker, reaction) is saved to the replier',
                    private: 'Any status reply is copied to the bot’s DM',
                    on: 'Request replies are saved to the replier (default)',
                    off: 'Auto-save disabled',
                };
                return extra.reply(box('SAVE STATUS', [
                    `➤ *Mode* : ${option}`,
                    `• ${descriptions[option]}`,
                ]));
            }

            const ctx = getMessageContextInfo(msg.message);
            const quotedMsg = ctx?.quotedMessage;

            if (!quotedMsg) {
                if (extra.forwardToSelf) return;
                return extra.reply(box('SAVE STATUS', [
                    `◷ Current: *${getSaveStatusMode()}*`,
                    `➤ *all* : any reply saved to the replier`,
                    `➤ *private* : any reply copied to bot DM`,
                    `➤ *on* : only “save / send / please” replies`,
                    `➤ *off* : disabled`,
                    `• Set mode: *${prefix}savestatus <mode>*`,
                    `• Manual: reply to a status with *${prefix}save*`,
                ]));
            }


            const media = await downloadStatus(quotedMsg);
            const destination = getSaveStatusMode() === 'private' ? getBotSelfJid(sock) : chatId;
            if (destination) await sendSavedStatus(sock, destination, media);

        } catch (error) {
            await extra.reply(box('SAVE STATUS', [
                `✘ Failed: ${error.message}`,
            ]));
        }
    }
};
