/**
 * Resolve the key of the message a command is replying to.
 *
 * A pin needs an exact `WAMessageKey`, including `fromMe` — get that wrong and
 * WhatsApp pins nothing on the recipient's side, silently. So the order below is
 * "know it" before "infer it", and a refusal is preferred over a guess.
 */

function normalizeJid(jid) {
    return String(jid || '').split(':')[0].split('@')[0];
}

function isSelfChat(sock, jid) {
    if (!jid || !jid.endsWith('@s.whatsapp.net')) return false;
    const own = new Set([sock.user?.id, sock.user?.lid].map(normalizeJid).filter(Boolean));
    return own.has(normalizeJid(jid));
}

function findStoredKey(sock, jid, stanzaId) {
    const chats = sock.botStore?.messages;
    if (!chats?.get) return null;

    const direct = chats.get(jid)?.get?.(stanzaId);
    if (direct?.key?.id) return { ...direct.key, remoteJid: jid };

    // ids are globally unique, so a message quoted here may be filed under
    // another chat (self-chat, a re-keyed chat, a linked device)
    try {
        const buckets = typeof chats.values === 'function' ? chats.values() : [];
        for (const bucket of buckets) {
            const hit = bucket?.get?.(stanzaId);
            if (hit?.key?.id) return { ...hit.key, remoteJid: jid };
        }
    } catch (_) {
        /* an exotic store is not a reason to refuse a pin */
    }

    return null;
}

function getContextInfo(msg) {
    const message = msg.message?.ephemeralMessage?.message || msg.message;
    return [
        message?.extendedTextMessage?.contextInfo,
        message?.imageMessage?.contextInfo,
        message?.videoMessage?.contextInfo,
        message?.audioMessage?.contextInfo,
        message?.documentMessage?.contextInfo,
        message?.stickerMessage?.contextInfo,
        message?.buttonsResponseMessage?.contextInfo,
        message?.listResponseMessage?.contextInfo,
        message?.templateButtonReplyMessage?.contextInfo,
        message?.contextInfo,
    ].find((candidate) => candidate?.stanzaId);
}

async function getQuotedKey(sock, msg, jid) {
    const ctx = getContextInfo(msg);
    if (!ctx?.stanzaId) return null;

    // The store knows the real key, including whether it was ours — always
    // prefer it over anything inferred from the command itself.
    try {
        const stored = sock.botStore?.getMessageForKey?.({
            remoteJid: ctx.remoteJid || jid,
            remoteJidAlt: ctx.remoteJidAlt,
            participant: ctx.participant,
            id: ctx.stanzaId,
        });
        if (stored?.key?.id) return { ...stored.key, remoteJid: jid };
    } catch (_) {
        /* fall through to the map lookups */
    }

    const fromMap = findStoredKey(sock, jid, ctx.stanzaId);
    if (fromMap) return fromMap;

    // A self-chat is a DM whose only participant is the account itself, so every
    // message in it is ours. participant is never set in a DM, which is exactly
    // why this used to refuse here.
    if (isSelfChat(sock, jid)) {
        return { id: ctx.stanzaId, remoteJid: jid, fromMe: true };
    }

    const participant = ctx.participant || undefined;
    if (!participant) return null;

    const isGroup = jid.endsWith('@g.us');
    const ownIds = new Set([sock.user?.id, sock.user?.lid].map(normalizeJid).filter(Boolean));
    return {
        id: ctx.stanzaId,
        remoteJid: jid,
        fromMe: ownIds.has(normalizeJid(participant)),
        participant: isGroup ? participant : undefined,
    };
}

module.exports = { getQuotedKey, getContextInfo, normalizeJid, isSelfChat };
