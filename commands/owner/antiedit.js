/**
 * AntiEdit — catches message edits and reveals the original content.
 */

const database = require('../../database');
const { getMessageEditStats, getMessageSecretStoreInfo } = require('@whiskeysockets/baileys');
const { resolvePhone } = require('../../utils/jidHelper');

// The mode is bot-wide and has one source of truth: SQLite bot_settings.
const getMode = () => database.getAntieditMode();
const setMode = (mode) => database.setAntieditMode(mode);
const getTimezone = () => database.getTimeZone();

const messageStore = new Map();
/** Pseudo-chat holding every message by id, whatever chat it arrived in. */
const GLOBAL_CHAT_KEY = '*';
const MAX_MESSAGES_PER_CHAT = 300;
const MAX_CACHED_CHATS = 500;
const MESSAGE_TTL_MS = 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 5 * 60 * 1000;
let lastPruneAt = 0;

// WhatsApp may use a phone-number JID for the original message and a LID JID
// for the edit event. Keep both forms so edits are detected for every sender,
// including group administrators.
function chatIdCandidates(key = {}) {
    return [...new Set([
        key.remoteJid,
        key.remoteJidAlt,
    ].filter(value => typeof value === 'string' && value && value !== 'status@broadcast'))];
}

const WRAPPER_KEYS = [
    'ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2',
    'viewOnceMessageV2Extension', 'documentWithCaptionMessage',
    'deviceSentMessage', 'editedMessage',
];

function unwrapMessage(message) {
    let current = message;
    const seen = new Set();
    for (let depth = 0; current && typeof current === 'object' && depth < 12 && !seen.has(current); depth++) {
        seen.add(current);
        const wrapper = WRAPPER_KEYS.find(key => current[key]?.message && typeof current[key].message === 'object');
        if (wrapper) {
            current = current[wrapper].message;
            continue;
        }
        if (current.message && typeof current.message === 'object') {
            current = current.message;
            continue;
        }
        break;
    }
    return current;
}

function contentText(message) {
    const inner = unwrapMessage(message);
    if (!inner || typeof inner !== 'object') return null;
    if (typeof inner.conversation === 'string') return inner.conversation;
    for (const key of [
        'extendedTextMessage', 'imageMessage', 'videoMessage', 'documentMessage',
        'audioMessage', 'stickerMessage', 'contactMessage', 'locationMessage',
        'liveLocationMessage', 'pollCreationMessage', 'pollCreationMessageV2',
        'pollCreationMessageV3', 'buttonsResponseMessage', 'listResponseMessage',
    ]) {
        const value = inner[key];
        if (!value) continue;
        if (typeof value.text === 'string') return value.text;
        if (typeof value.caption === 'string') return value.caption;
        if (key.endsWith('Message')) return `[${key.replace(/Message$/, '').replace(/([a-z])([A-Z])/g, '$1 $2')} message]`;
    }
    return null;
}

function messageTimestamp(value) {
    if (typeof value === 'number') return value;
    if (typeof value === 'bigint') return Number(value);
    if (value && typeof value.toNumber === 'function') return value.toNumber();
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : Math.floor(Date.now() / 1000);
}

function pruneStore(now = Date.now()) {
    if (now - lastPruneAt < PRUNE_INTERVAL_MS && messageStore.size <= MAX_CACHED_CHATS) return;
    lastPruneAt = now;
    for (const [chatId, chatMap] of messageStore) {
        for (const [messageId, record] of chatMap) {
            if (now - record.cachedAt > MESSAGE_TTL_MS) chatMap.delete(messageId);
        }
        if (!chatMap.size) messageStore.delete(chatId);
    }
    while (messageStore.size > MAX_CACHED_CHATS) {
        messageStore.delete(messageStore.keys().next().value);
    }
}

function storeMessage(msg, sock) {
    try {
        if (!msg?.key?.id || !msg.message) return;
        const chatIds = chatIdCandidates(msg.key);
        const chatId = chatIds[0];
        if (!chatId) return;
        const rawSender = msg.key.participant || msg.key.remoteJidAlt || msg.key.remoteJid;

        const text = contentText(msg.message);
        if (text === null) return;

        const record = {
            sender: rawSender,
            senderAlt: msg.key.participantAlt || msg.key.participantPn || msg.key.remoteJidAlt || msg.key.remotePn || null,
            timestamp: messageTimestamp(msg.messageTimestamp),
            text,
            pushName: msg.pushName || null,
            cachedAt: Date.now(),
        };
        for (const candidate of chatIds) {
            if (!messageStore.has(candidate)) messageStore.set(candidate, new Map());
            const chatMap = messageStore.get(candidate);
            chatMap.set(msg.key.id, { ...record });
            if (chatMap.size > MAX_MESSAGES_PER_CHAT) chatMap.delete(chatMap.keys().next().value);
        }

        // An edit envelope addresses the chat from the editor's side, so its
        // remoteJid is not the chat the original lives in. Message ids are
        // unique, so every message is also filed chat-agnostically under '*'.
        if (!messageStore.has(GLOBAL_CHAT_KEY)) messageStore.set(GLOBAL_CHAT_KEY, new Map());
        const globalMap = messageStore.get(GLOBAL_CHAT_KEY);
        globalMap.set(msg.key.id, { ...record, chatId });
        if (globalMap.size > MAX_MESSAGES_PER_CHAT) globalMap.delete(globalMap.keys().next().value);

        pruneStore();
    } catch (_) {}
}

function getStoredEntryForKey(key, messageId) {
    for (const chatId of chatIdCandidates(key)) {
        const record = messageStore.get(chatId)?.get(messageId);
        if (record) return { chatId, record };
    }

    // Fall back to the chat-agnostic index: the key we were handed may be the
    // envelope's view of the chat, not the chat the message actually lives in.
    const globalRecord = messageStore.get(GLOBAL_CHAT_KEY)?.get(messageId);
    if (globalRecord) return { chatId: globalRecord.chatId, record: globalRecord };

    return null;
}

function botSelfJid(sock) {
    const id = sock.user?.phoneNumber || sock.user?.id;
    if (!id) return null;
    const match = String(id).match(/^([^:@]+)(?::[^@]+)?@([^@]+)$/);
    return match ? `${match[1]}@${match[2] === 'c.us' ? 's.whatsapp.net' : match[2]}` : id;
}

/** Format a message timestamp for the card. */
function editTimeLabel(timestamp) {
    return timestamp
        ? new Date(timestamp * 1000).toLocaleString('en-GB', {
            hour12: false,
            timeZone: getTimezone(),
            day: '2-digit', month: '2-digit', year: 'numeric',
            hour: '2-digit', minute: '2-digit',
        })
        : new Date().toLocaleString()
}

/** The anti-edit card itself, shared by both delivery paths. */
function buildEditCard({ originalText, editedText, displaySender, chatId, targetJid, timestamp, encrypted }) {
    const isGroup   = String(chatId).endsWith('@g.us');
    const chatLabel = targetJid !== chatId
        ? `\n💬 *${isGroup ? 'Group' : 'DM'}:* ${String(chatId).split('@')[0]}`
        : '';
    const chatType  = isGroup ? '👥 Group' : '💬 Private Chat';
    const readmore  = String.fromCharCode(8206).repeat(4001);
    const source    = encrypted ? ' 🔐' : '';

    return `✏️ *EDITED MESSAGE* ✏️${source}\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `👤 *Sender:* @${displaySender}\n` +
        `📌 *Chat:* ${chatType}\n` +
        `🕐 *Time:* ${timestamp}` +
        chatLabel + '\n' +
        `━━━━━━━━━━━━━━━━━━━━\n${readmore}\n` +
        `📝 *Original:*\n${originalText === null ? '_Not cached_' : originalText || '_Empty_'}\n\n` +
        `📝 *Edited to:*\n${editedText || '_Empty_'}\n` +
        `━━━━━━━━━━━━━━━━━━━━`;
}

async function handleAntiEdit(sock, updates) {
    const mode = getMode();
    if (mode === 'off') return;

    const selfJid = botSelfJid(sock);

    for (const { key, update } of updates) {
        try {
            const proto = update?.message?.protocolMessage;
            const newMsg =
                proto?.editedMessage ||
                update?.message?.editedMessage?.message ||
                null;

            if (!newMsg) continue;

            const originalMsgId = proto?.key?.id || key.id;
            const editKey       = { ...key, ...(proto?.key || {}) };
            const found         = getStoredEntryForKey(editKey, originalMsgId);
            const chatId        = found?.chatId || chatIdCandidates(editKey)[0];
            if (!chatId) continue;
            const targetJid     = mode === 'pm' && selfJid ? selfJid : chatId;
            const original      = found?.record || null;
            const originalText  = original ? original.text : null;

            const rawSender = original?.sender || key.participant || key.remoteJid || '';
            const sender    = rawSender.includes(':')
                ? rawSender.split(':')[0] + '@s.whatsapp.net'
                : rawSender;
            const senderNum = sender.split('@')[0];

            const editedText = contentText(newMsg);

            if (editedText === null) continue;
            if (originalText !== null && originalText === editedText) continue;

            const resolvedSender = await resolvePhone(sock, rawSender, {
                alt: original?.senderAlt || key.participantAlt || key.participantPn,
                groupJid: chatId.endsWith('@g.us') ? chatId : null,
            });
            const mentionJid = resolvedSender ? `${resolvedSender}@s.whatsapp.net` : sender;
            const displaySender = resolvedSender || senderNum;

            const replyText = buildEditCard({
                originalText,
                editedText,
                displaySender,
                chatId,
                targetJid,
                timestamp: editTimeLabel(original?.timestamp),
                encrypted: false,
            });

            await sock.sendMessage(targetJid, {
                text: replyText,
                mentions: mentionJid ? [mentionJid] : [],
            });

            for (const candidate of chatIdCandidates(editKey)) {
                const cached = messageStore.get(candidate)?.get(originalMsgId);
                if (cached) cached.text = editedText;
            }
        } catch (e) {
            // Anti-edit failures are non-fatal and intentionally quiet.
        }
    }
}

/** Counters from the library, so a silent failure is visible on demand. */
const diagnosticLines = () => {
    try {
        const stats = getMessageEditStats();
        const store = getMessageSecretStoreInfo();
        const failures = Object.entries(stats.failures || {})
            .map(([code, count]) => `• ${code} × ${count} — ${stats.codes[code]}`);

        // Never print store.file: it is an absolute path on the host and
        // this card can land in a group. The trailing segment is enough to
        // tell one store apart from another.
        const storeName = String(store.file || '').split(/[\\/]/).pop() || 'msgsecrets.json';

        const lines = [
            `🔓 Decrypted: ${stats.decrypted}`,
            `🗄 Secrets: ${store.entries} held ≤ ${Math.round((store.ttlMs || 0) / 60000)} min → ${storeName}`
        ];

        if (failures.length) {
            lines.push('', 'Failures:', ...failures);
        } else {
            lines.push('', 'Failures: none');
        }

        return lines.join('\n');
    } catch (error) {
        return 'Diagnostics unavailable.';
    }
};

module.exports = {
    name: 'antiedit',
    aliases: ['antieditmsg', 'editdetect'],
    category: 'owner',
    description: 'Detect and reveal edited messages',
    usage: '.antiedit on | pm | chat | off | status',
    ownerOnly: true,

    storeMessage,
    handleAntiEdit,

    async execute(sock, msg, args, extra) {
        const { reply } = extra;
        const sub  = (args[0] || '').toLowerCase();
        const mode = getMode();

        const statusLabel =
            mode === 'chat' ? '✅ ON — Chat' :
            mode === 'pm'   ? '✅ ON — PM'   : '❌ OFF';

        if (!sub || sub === 'status') {
            return reply(`✏️ Anti-Edit: *${statusLabel}*\n\n${diagnosticLines()}\n\n.antiedit on | pm | chat | off`);
        }

        if (sub === 'on' || sub === 'chat') {
            setMode('chat');
            return reply('✏️ Anti-Edit set to *ON* — edits revealed in chat.');
        }

        if (sub === 'pm') {
            setMode('pm');
            return reply('✏️ Anti-Edit set to *Private* — edits sent to bot self-chat.');
        }

        if (sub === 'off') {
            setMode('off');
            return reply('✏️ Anti-Edit set to *OFF*.');
        }

        return reply('⚠️ Usage: .antiedit on | pm | chat | off | status');
    }
};
