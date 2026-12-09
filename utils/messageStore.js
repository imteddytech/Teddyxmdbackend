'use strict';

/**
 * June X — alias-aware in-memory WhatsApp message store.
 *
 * The nested `messages` map remains compatible with commands that read
 * messages.get(jid).get(id). Entries are additionally indexed across JID
 * aliases so Baileys and view-once recovery can resolve the same message when
 * WhatsApp supplies a PN JID in one place and a LID JID in another.
 */
function createMessageStore({ maxPerChat = 20, maxChats = 300, maxMessages = 1500 } = {}) {
    const messages = new Map(); // jid -> Map<msgId, msg>
    const entries = new Map(); // entryKey -> { msg, id, jids }
    const entriesById = new Map(); // msgId -> Set<entryKey>

    const normalizeAliases = (values) => new Set(
        values.flatMap((value) => typeof value === 'string' && value ? [value] : [])
    );

    function removeEntry(entryKey) {
        const entry = entries.get(entryKey);
        if (!entry) return false;
        entries.delete(entryKey);
        for (const jid of entry.jids) {
            const chat = messages.get(jid);
            if (chat?.get(entry.id) === entry.msg) {
                chat.delete(entry.id);
                if (chat.size === 0) messages.delete(jid);
            }
        }
        const keys = entriesById.get(entry.id);
        keys?.delete(entryKey);
        if (keys?.size === 0) entriesById.delete(entry.id);
        return true;
    }

    function touchEntry(entryKey, entry) {
        entries.delete(entryKey);
        entries.set(entryKey, entry);
        for (const jid of entry.jids) {
            const chat = messages.get(jid);
            if (chat) {
                messages.delete(jid);
                messages.set(jid, chat);
            }
        }
    }

    function removeOldestFromChat(jid) {
        const chat = messages.get(jid);
        if (!chat?.size) return false;
        const [id, msg] = chat.entries().next().value;
        const keys = entriesById.get(id);
        const entryKey = [...(keys || [])].find((key) => {
            const entry = entries.get(key);
            return entry?.msg === msg && entry.jids.has(jid);
        });
        if (entryKey) return removeEntry(entryKey);
        chat.delete(id);
        if (chat.size === 0) messages.delete(jid);
        return true;
    }

    function storeMessage(jid, msg, additionalJids = []) {
        const id = msg?.key?.id;
        if (!id || !msg?.message) return;

        // A status arrives as status@broadcast with the poster in remoteJidAlt. Aliasing
        // that would file the status under the poster's own chat, which is how a status
        // used to show up in the chat list as a message from that person.
        const isBroadcast = String(jid || msg.key?.remoteJid || '').endsWith('@broadcast');
        const jids = isBroadcast
            ? new Set(['status@broadcast'])
            : normalizeAliases([
                jid,
                msg.key?.remoteJid,
                msg.key?.remoteJidAlt,
                ...(Array.isArray(additionalJids) ? additionalJids : [additionalJids]),
            ]);
        if (!jids.size) return;

        const canonicalJid = [...jids].sort()[0];
        const entryKey = `${id}\u0000${canonicalJid}`;
        removeEntry(entryKey);

        // Replacements for an alias/id pair should replace the previous payload,
        // even if WhatsApp changed the set/order of aliases on the update.
        for (const key of [...(entriesById.get(id) || [])]) {
            const prior = entries.get(key);
            if (prior && [...jids].some((alias) => prior.jids.has(alias))) removeEntry(key);
        }

        const entry = { msg, id, jids };
        entries.set(entryKey, entry);
        if (!entriesById.has(id)) entriesById.set(id, new Set());
        entriesById.get(id).add(entryKey);

        for (const alias of jids) {
            let chat = messages.get(alias);
            if (!chat) {
                chat = new Map();
                messages.set(alias, chat);
            } else {
                messages.delete(alias);
                messages.set(alias, chat);
            }
            chat.set(id, msg);
            while (chat.size > maxPerChat) removeOldestFromChat(alias);
        }

        while (entries.size > maxMessages) {
            removeEntry(entries.keys().next().value);
        }
        while (messages.size > maxChats) {
            const oldestJid = messages.keys().next().value;
            while (messages.has(oldestJid)) removeOldestFromChat(oldestJid);
        }
    }

    function getMessageForKey(key) {
        const id = key?.id;
        if (!id) return null;
        const requestedJids = normalizeAliases([key.remoteJid, key.remoteJidAlt]);
        const keys = [...(entriesById.get(id) || [])].reverse();
        for (const entryKey of keys) {
            const entry = entries.get(entryKey);
            if (!entry) continue;
            if (requestedJids.size && entry.jids.size &&
                ![...requestedJids].some((jid) => entry.jids.has(jid))) continue;
            touchEntry(entryKey, entry);
            return entry.msg;
        }
        return null;
    }

    function evictOldestChats(target) {
        const limit = Math.max(0, Math.floor(target));
        while (messages.size > limit) {
            const oldestJid = messages.keys().next().value;
            while (messages.has(oldestJid)) removeOldestFromChat(oldestJid);
        }
        return messages.size;
    }

    return {
        messages,
        maxPerChat,
        maxChats,
        maxMessages,
        storeMessage,
        getMessageForKey,
        evictOldestChats,

        // Store each incoming upsert before the bot's command handler consumes it.
        bind(ev) {
            ev.on('messages.upsert', ({ messages: upserted }) => {
                for (const msg of upserted || []) {
                    storeMessage(msg.key?.remoteJid, msg, [msg.key?.remoteJidAlt]);
                }
            });
        },

        async loadMessage(jid, id) {
            const msg = messages.get(jid)?.get(id) || null;
            if (msg) {
                const keys = entriesById.get(id);
                const entryKey = [...(keys || [])].find((key) => entries.get(key)?.msg === msg);
                if (entryKey) touchEntry(entryKey, entries.get(entryKey));
            }
            return msg;
        },
    };
}

module.exports = { createMessageStore };
