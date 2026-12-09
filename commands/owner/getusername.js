const database = require('../../database');
const { buildComparableIds } = require('../../utils/jidHelper');

module.exports = {
    name: 'getusername',
    category: 'general',
    description: 'Get the WhatsApp username of the user whose message you replied to',
    usage: '.getusername (reply to a message)',

    async execute(sock, msg, args, extra = {}) {
        const from = extra.from || msg.key?.remoteJid;
        const contextInfo = getContextInfo(msg?.message);
        const prefix = database.getBotSetting('prefix') || '.';

        if (!contextInfo?.stanzaId) {
            return await sock.sendMessage(from, {
                text: `Reply to a WhatsApp message with ${prefix}getusername.`
            }, { quoted: msg });
        }

        const chatId = contextInfo.remoteJid || from;
        const quotedMessage = await loadQuotedMessage(sock, chatId, contextInfo.stanzaId);
        const quotedKey = quotedMessage?.key || {};

        // Username fields are distinct from display names such as pushName.
        const contextUsername = getUsername(contextInfo);
        if (contextUsername && quotedKey.fromMe !== true) {
            return sendUsername(sock, from, msg, contextUsername);
        }

        const quotedUsername = quotedKey.fromMe === true ? null : getUsername(quotedKey);
        if (quotedUsername) {
            return sendUsername(sock, from, msg, quotedUsername);
        }

        const isGroup = String(chatId).endsWith('@g.us');
        const targetJids = [
            contextInfo.participant,
            contextInfo.participantAlt,
            contextInfo.participantPn,
            contextInfo.participantLid,
            quotedKey.participant,
            quotedKey.participantAlt,
            quotedKey.participantPn,
        ].filter(Boolean);

        if (!isGroup && quotedKey.fromMe !== true) {
            targetJids.push(quotedKey.remoteJid, quotedKey.remoteJidAlt, quotedKey.remotePn);
        }

        const profileUsername = findUsernameInMetadata(sock, extra.groupMetadata, targetJids);
        if (profileUsername) {
            return sendUsername(sock, from, msg, profileUsername);
        }

        // The original message may have fallen out of the per-chat LRU store;
        // use other stored messages from the same identity as a best-effort source.
        const storedUsername = findUsernameInStoredMessages(sock, targetJids);
        if (storedUsername) {
            return sendUsername(sock, from, msg, storedUsername);
        }

        return await sock.sendMessage(from, {
            text: 'I could not find a WhatsApp username for the replied message. The account may not have a username available to the bot.'
        }, { quoted: msg });
    }
};

function getContextInfo(message) {
    const messageTypes = [
        'extendedTextMessage', 'imageMessage', 'videoMessage', 'documentMessage',
        'audioMessage', 'stickerMessage', 'buttonsResponseMessage', 'listResponseMessage'
    ];
    for (const type of messageTypes) {
        const contextInfo = message?.[type]?.contextInfo;
        if (contextInfo) return contextInfo;
    }
    return null;
}

async function loadQuotedMessage(sock, chatId, messageId) {
    try {
        const chatMessages = sock?.botStore?.messages?.get(chatId);
        const stored = chatMessages instanceof Map ? chatMessages.get(messageId) : null;
        if (stored) return stored;
        if (typeof sock?.botStore?.loadMessage === 'function') {
            return await sock.botStore.loadMessage(chatId, messageId);
        }
    } catch (_) {}
    return null;
}

function getUsername(source) {
    if (!source || typeof source !== 'object') return null;
    for (const field of ['username', 'userName', 'participantUsername', 'remoteJidUsername']) {
        const username = cleanUsername(source[field]);
        if (username) return username;
    }
    return null;
}

function findUsernameInMetadata(sock, groupMetadata, targetJids) {
    if (!targetJids.length) return null;
    const targetIds = new Set(targetJids.flatMap(buildComparableIds));
    const matches = values => values.filter(Boolean).some(value =>
        buildComparableIds(value).some(id => targetIds.has(id))
    );

    for (const participant of groupMetadata?.participants || []) {
        if (!participant || typeof participant !== 'object') continue;
        if (matches([participant.id, participant.lid, participant.userJid, participant.phoneNumber, participant.pn])) {
            const username = getUsername(participant);
            if (username) return username;
        }
    }

    for (const source of [sock?.contacts, sock?.botContacts, sock?.botStore?.contacts]) {
        for (const [key, contact] of entries(source)) {
            if (!contact || typeof contact !== 'object') continue;
            if (matches([key, contact.id, contact.lid, contact.userJid, contact.phoneNumber, contact.pn])) {
                const username = getUsername(contact);
                if (username) return username;
            }
        }
    }
    return null;
}

function findUsernameInStoredMessages(sock, targetJids) {
    if (!targetJids.length) return null;
    const targetIds = new Set(targetJids.flatMap(buildComparableIds));
    const chats = sock?.botStore?.messages;
    if (!(chats instanceof Map)) return null;

    for (const chatMessages of chats.values()) {
        if (!(chatMessages instanceof Map)) continue;
        for (const message of chatMessages.values()) {
            const key = message?.key || {};
            if (key.fromMe === true) continue;
            const ids = [key.participant, key.participantAlt, key.participantPn, key.remoteJid, key.remoteJidAlt, key.remotePn];
            const matches = ids.filter(Boolean).some(value =>
                buildComparableIds(value).some(id => targetIds.has(id))
            );
            if (matches) {
                const username = getUsername(key);
                if (username) return username;
            }
        }
    }
    return null;
}

function entries(source) {
    if (source instanceof Map) return [...source.entries()];
    if (Array.isArray(source)) return source.map((item, index) => [String(index), item]);
    if (source && typeof source === 'object') return Object.entries(source);
    return [];
}

function cleanUsername(value) {
    const username = String(value || '').trim().replace(/^@+/, '').replace(/[\r\n\s]+/g, '');
    return username || null;
}

async function sendUsername(sock, from, msg, username) {
    return await sock.sendMessage(from, {
        text: `wa.me/@${username}`
    }, { quoted: msg });
}
