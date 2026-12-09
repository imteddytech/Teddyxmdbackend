/**
 * deletechat — app-state `regular.deleteChat`, the destructive one.
 *
 *   { delete: true, lastMessages: [...] }
 *
 * Removes the chat from YOUR chat list entirely. Previously this was an alias of
 * `.clearchat`, which meant the name said "delete the chat" and the code did
 * exactly that — while the file was documented as merely clearing messages. Now
 * the two are separate commands and each does what its name says:
 *
 *   .clearchat   → messages gone, chat stays
 *   .deletechat  → chat gone
 *
 * Nobody else is affected. The other participants keep the conversation.
 *
 * ── Why it says nothing on success ────────────────────────────────────────
 *
 * `reply` sends into the chat that was just deleted, and WhatsApp re-creates
 * a chat to hold an incoming message. So a "deleted" confirmation brings the
 * chat back with one notification in it. Success is therefore silent.
 */

const { applyChatPatch, explain } = require('../../utils/appState/chatPatch');

const deletechat = {
    name: 'deletechat',
    aliases: ['removechat'],
    description: 'Delete this chat from your chat list entirely (app state)',
    usage: '.deletechat',
    ownerOnly: false,
    groupOnly: false,

    async execute(sock, msg, args, extra = {}) {
        const chatId = extra.from || msg.key?.remoteJid;
        const reply = extra.reply;
        if (!chatId) return reply('❌ Could not resolve this chat.');

        const isGroup = String(chatId || '').endsWith('@g.us');
        const isOwnerOrSudo = Boolean(extra.isOwner || extra.isSudo);

        if (isGroup && !isOwnerOrSudo && !extra.isAdmin) {
            return reply('❌ Only group admins or bot owner can delete this chat.');
        }
        if (!isGroup && !isOwnerOrSudo && !extra.fromMe) {
            return reply('❌ Only the bot owner can delete DM chats.');
        }

        try {
            // Only the outcome of a FAILED patch is worth a message, and that
            // reply is safe because the chat still exists.
            //
            // Success must stay silent. `reply` is bound to `from`, so it sends
            // into the chat that was just deleted — and WhatsApp re-creates a
            // chat to hold an incoming message. Confirming the deletion with a
            // message therefore undoes it: the chat reappears with one
            // notification in it, which is what happened on 2026-12-03.
            //
            // There is no second channel to report through (no DMs to owner
            // from here), so a successful delete says nothing.
            const result = await applyChatPatch(sock, chatId, { delete: true });
            if (!result.ok) return reply(explain(result.reason));

            return;
        } catch (err) {
            return reply(`❌ Failed to delete this chat.\n\n_${err?.message || 'unknown error'}_`);
        }
    },
};

module.exports = deletechat;
