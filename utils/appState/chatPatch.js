/**
 * chatPatch — one guarded door into `sock.chatModify`.
 *
 * Every App-State command funnels through here. The reason is the library's own
 * warning:
 *
 *   "If you send a malformed or inconsistent chatModify update, WhatsApp may log
 *    you out of all your devices and require you to log in again. Always pass the
 *    correct lastMessages array when the API requires it."
 *
 * A logout is the worst possible failure mode here, so this module refuses to
 * build a patch that is missing something the call requires, rather than passing
 * a half-formed object to the library and hoping.
 *
 * The exact ChatModification shape differs per operation, and only some of them
 * want `lastMessages`:
 *
 *   { archive: boolean, lastMessages: [...] }   lastMessages REQUIRED
 *   { delete: true,      lastMessages: [...] }   lastMessages REQUIRED
 *   { clear,             lastMessages: [...] }   lastMessages REQUIRED
 *   { markRead: boolean, lastMessages: [...] }   lastMessages REQUIRED
 *   { pin: boolean }                             no lastMessages
 *   { mute: number|null }                        no lastMessages
 *   { star: { messages: [...], star: boolean } } no lastMessages
 *   { pushNameSetting: string }                  no lastMessages
 */

// Operations that cannot be sent without a lastMessages array.
// Operations that cannot be sent without a lastMessages array.
//
// `clear` and `markRead` are here because both reconcile against the chat's
// newest message. `deleteForMe` is NOT: it carries its own key + timestamp and
// must not be given a lastMessages array.
const NEEDS_LAST_MESSAGES = new Set(['archive', 'delete', 'clear', 'markRead']);

// Operations where sending a lastMessages array is actively wrong.
const FORBIDS_LAST_MESSAGES = new Set([
    'pin', 'mute', 'star', 'pushNameSetting', 'deleteForMe',
    'addChatLabel', 'removeChatLabel', 'addMessageLabel', 'removeMessageLabel',
]);

// How many stored messages to send as the reconciliation payload. WhatsApp only
// needs one; a couple is harmless and covers the case where the newest entry is
// something it will not accept (a reaction, a revoke).
const DEFAULT_LAST_MESSAGES = 2;

function isChatModifySupported(sock) {
    return typeof sock?.chatModify === 'function';
}

/**
 * Normalise whatever the store handed us into the { key, messageTimestamp } pair
 * the library expects. Returns null for anything unusable, so a bad entry is
 * dropped instead of poisoning the patch.
 */
function toLastMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const key = msg.key;
    if (!key || typeof key !== 'object' || !key.id || !key.remoteJid) return null;

    let ts = msg.messageTimestamp;
    if (ts && typeof ts.toNumber === 'function') ts = ts.toNumber();
    ts = Number(ts);
    if (!Number.isFinite(ts) || ts <= 0) return null;

    return {
        key: {
            remoteJid: key.remoteJid,
            fromMe: Boolean(key.fromMe),
            id: key.id,
            ...(key.participant ? { participant: key.participant } : {}),
        },
        messageTimestamp: ts,
    };
}

/**
 * Pull the newest stored messages for a chat.
 *
 * The in-memory store is a plain Map<jid, Map<id, msg>> and Map preserves
 * insertion order, so iterating backwards gives newest-first.
 */
function collectLastMessages(sock, jid, limit = DEFAULT_LAST_MESSAGES) {
    const chat = sock?.botStore?.messages?.get?.(jid);
    if (!chat || !chat.size) return [];

    const out = [];
    const entries = [...chat.values()];
    for (let i = entries.length - 1; i >= 0 && out.length < limit; i -= 1) {
        const normalised = toLastMessage(entries[i]);
        if (normalised) out.push(normalised);
    }
    return out;
}

/**
 * Send an app-state patch, after checking it carries whatever it requires.
 *
 * @returns {Promise<{ok: boolean, reason?: string}>} — throws only on a real
 *          network/protocol failure, so callers can tell "we refused to send"
 *          apart from "WhatsApp rejected it".
 */
async function applyChatPatch(sock, jid, patch, { lastMessages } = {}) {
    if (!jid) return { ok: false, reason: 'no-chat' };
    if (!isChatModifySupported(sock)) return { ok: false, reason: 'unsupported' };
    if (!patch || typeof patch !== 'object') return { ok: false, reason: 'empty-patch' };

    const op = Object.keys(patch).find((k) => NEEDS_LAST_MESSAGES.has(k));
    if (op) {
        const messages = Array.isArray(lastMessages) && lastMessages.length
            ? lastMessages.filter(toLastMessage)
            : collectLastMessages(sock, jid);

        // Refusing here is the point of this module: an archive/delete/clear/
        // markRead with an empty lastMessages array is exactly the "inconsistent"
        // update the library warns can log the account out.
        if (!messages.length) return { ok: false, reason: 'no-last-message' };

        patch = { ...patch, lastMessages: messages };
    }

    // A lastMessages array on an operation that does not take one is itself an
    // "inconsistent" patch. Strip it rather than trusting the caller.
    const forbidden = Object.keys(patch).find((k) => FORBIDS_LAST_MESSAGES.has(k));
    if (forbidden && 'lastMessages' in patch) {
        const { lastMessages: _drop, ...rest } = patch;
        patch = rest;
    }

    await sock.chatModify(patch, jid);
    return { ok: true };
}

/** Human-readable explanation for each refusal above. */
function explain(reason) {
    switch (reason) {
        case 'unsupported':
            return '❌ This Baileys runtime does not support chat modification (no `chatModify`).';
        case 'no-chat':
            return '❌ Could not resolve which chat this refers to.';
        case 'no-last-message':
            return '❌ This chat has no message in memory yet, and this operation cannot be sent without one.\n\nSend any message in the chat, then try again.';
        case 'empty-patch':
            return '❌ Internal error: empty patch. Nothing was sent.';
        default:
            return `❌ Could not apply that change (${reason || 'unknown reason'}).`;
    }
}

module.exports = {
    applyChatPatch,
    collectLastMessages,
    isChatModifySupported,
    explain,
    NEEDS_LAST_MESSAGES,
    FORBIDS_LAST_MESSAGES,
};
