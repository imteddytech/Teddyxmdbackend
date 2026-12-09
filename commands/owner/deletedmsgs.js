'use strict';

const database = require('../../database');

const MAX_AGE_MS = 3 * 60 * 60 * 1000;
const MAX_RESULTS = 20;

function timestampMs(entry) {
    const storedAt = Number(entry?.storedAt);
    if (Number.isFinite(storedAt) && storedAt > 0) return storedAt;

    const messageTimestamp = Number(entry?.payload?.timestamp);
    if (!Number.isFinite(messageTimestamp) || messageTimestamp <= 0) return 0;
    return messageTimestamp < 1e12 ? messageTimestamp * 1000 : messageTimestamp;
}

function timeAgo(timestamp) {
    const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
    if (seconds < 60) return `${seconds}s ago`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
    return `${Math.floor(seconds / 3600)}h ago`;
}

function cleanPreview(value, limit = 60) {
    return String(value || '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, limit);
}

function getContentPreview(payload) {
    const type = String(payload?.type || 'text').toLowerCase();
    const inner = payload?.inner || {};
    const text = cleanPreview(payload?.text);

    switch (type) {
        case 'text':
            return `💬 ${text || '(text)'}`;
        case 'image':
            return `🖼️ Image${text ? ` — ${cleanPreview(text, 40)}` : ''}`;
        case 'video':
            return `🎥 Video${text ? ` — ${cleanPreview(text, 40)}` : ''}`;
        case 'audio':
            return inner.audioMessage?.ptt ? '🎤 Voice note' : '🎵 Audio';
        case 'sticker':
            return '🪄 Sticker';
        case 'document':
            return `📄 ${cleanPreview(inner.documentMessage?.fileName || 'Document', 60)}`;
        default:
            return `📦 ${cleanPreview(type, 40) || 'Unknown'}`;
    }
}

function senderNumber(entry) {
    return String(entry?.payload?.sender || '').split('@')[0].split(':')[0] || 'unknown';
}

function senderLabel(entry) {
    const number = senderNumber(entry);
    return `+${number}`;
}

module.exports = {
    name: 'deletedmsgs',
    aliases: ['dmsgs', 'antidb'],
    category: 'owner',
    ownerOnly: true,
    description: 'Browse recently cached anti-delete messages',
    usage: '.deletedmsgs [list [n] | chat [n] | stats]',

    async execute(sock, msg, args, extra) {
        const chatId = extra?.from || msg?.key?.remoteJid;
        const reply = extra?.reply;
        if (typeof reply !== 'function') return;
        if (!extra.isOwner) return reply('❌ This command is available to the bot owner only.');

        const sub = String(args?.[0] || '').toLowerCase();
        const parsedLimit = Number.parseInt(args?.[1], 10);
        const limit = Number.isFinite(parsedLimit) && parsedLimit > 0
            ? Math.min(parsedLimit, MAX_RESULTS)
            : 10;

        let records;
        try {
            records = database.getAntideleteMessages();
            if (!Array.isArray(records)) records = [];
        } catch (error) {
            console.error('[deletedmsgs] cache lookup failed:', error?.message || error);
            return reply('❌ Could not read the anti-delete message cache.');
        }

        const now = Date.now();
        const entries = records
            .map((record) => ({ ...record, _timestamp: timestampMs(record) }))
            .filter((record) => record._timestamp > 0 && now - record._timestamp <= MAX_AGE_MS)
            .sort((a, b) => b._timestamp - a._timestamp);

        if (entries.length === 0) {
            return reply(`📭 *Deleted Messages DB*\n\nNo messages cached yet.\nEnable anti-delete with \`${extra.prefix || '.'}antidelete on\` to start capturing.`);
        }

        if (!sub || sub === 'list' || sub === 'all') {
            const shown = entries.slice(0, limit);
            const lines = shown.map((entry, index) => {
                const number = senderNumber(entry);
                const sender = entry.payload?.pushName
                    ? `${cleanPreview(entry.payload.pushName, 40)} (+${number})`
                    : senderLabel(entry);
                const chat = String(entry.chatId || '').endsWith('@g.us') ? '👥' : '👤';
                return `${index + 1}. ${chat} *${sender}*\n   ${getContentPreview(entry.payload)}\n   🕒 ${timeAgo(entry._timestamp)}`;
            }).join('\n\n');

            return reply(`🗑️ *Last ${shown.length} Deleted Messages*\n_(${entries.length} total cached, <3h old)_\n\n${lines}\n\n_Use \`${extra.prefix || '.'}deletedmsgs chat\` to filter by this chat._`);
        }

        if (sub === 'chat' || sub === 'here') {
            const filtered = entries.filter((entry) => entry.chatId === chatId).slice(0, limit);
            if (filtered.length === 0) return reply('📭 No deleted messages cached for this chat yet.');

            const lines = filtered.map((entry, index) =>
                `${index + 1}. 👤 *${senderLabel(entry)}*\n   ${getContentPreview(entry.payload)}\n   🕒 ${timeAgo(entry._timestamp)}`
            ).join('\n\n');
            return reply(`🗑️ *Deleted Messages — This Chat*\n_(${filtered.length} found)_\n\n${lines}`);
        }

        if (sub === 'stats') {
            const chatCounts = new Map();
            for (const entry of entries) {
                const id = String(entry.chatId || 'unknown');
                chatCounts.set(id, (chatCounts.get(id) || 0) + 1);
            }
            const topChats = [...chatCounts.entries()]
                .sort((a, b) => b[1] - a[1])
                .slice(0, 5)
                .map(([jid, count]) => {
                    const label = jid.endsWith('@g.us')
                        ? `👥 Group (${jid.split('@')[0]})`
                        : `👤 +${jid.split('@')[0]}`;
                    return `• ${label}: ${count} msg(s)`;
                }).join('\n');

            return reply(
                `📊 *Anti-Delete DB Stats*\n\n` +
                `💾 Cached (last 3h): ${entries.length}\n` +
                `💬 Active chats: ${chatCounts.size}\n\n` +
                `*Top chats:*\n${topChats}\n\n` +
                `_Use \`${extra.prefix || '.'}antidelete off\` to disable anti-delete._`
            );
        }

        return reply(
            `🗑️ *Deleted Messages Browser*\n\n` +
            `• \`${extra.prefix || '.'}deletedmsgs\` — last 10 deleted msgs\n` +
            `• \`${extra.prefix || '.'}deletedmsgs list 20\` — last 20\n` +
            `• \`${extra.prefix || '.'}deletedmsgs chat\` — this chat only\n` +
            `• \`${extra.prefix || '.'}deletedmsgs chat 5\` — last 5 from this chat\n` +
            `• \`${extra.prefix || '.'}deletedmsgs stats\` — breakdown by chat`
        );
    }
};
