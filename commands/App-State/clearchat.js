/**
 * clearchat — app-state `regular.clearChat`, which KEEPS the chat.
 *
 * This is the operation the original `commands/owner/clearchat.js` claimed to
 * do but did not. That file sent:
 *
 *     { delete: true, lastMessages: [...] }      → regular.deleteChat
 *                                                   removes the chat entirely
 *
 * while its own header said "Clears the chat in your own app state, keeping the
 * history on WhatsApp's servers for the other participants." The comment
 * described clearChat; the code did deleteChat.
 *
 * The difference is the point:
 *
 *   clear  → messages gone, the chat itself stays in your list
 *   delete → the whole chat disappears from your list
 *
 * `.clearchat` now does what its name says. `.deletechat` — which used to be
 * just an alias of this — is a separate command that does the destructive one,
 * because two operations should not hide behind one name.
 *
 * Both require lastMessages.
 */

const { applyChatPatch, explain } = require('../../utils/appState/chatPatch');

function guard(target, extra, verb, onAllow) {
    const chatId = target;
    const isGroup = String(chatId || '').endsWith('@g.us');
    const isOwnerOrSudo = Boolean(extra.isOwner || extra.isSudo);

    // Group: admins or the bot owner may clear it.
    if (isGroup && !isOwnerOrSudo && !extra.isAdmin) {
        return extra.reply(`❌ Only group admins or bot owner can ${verb} this chat.`);
    }
    // DM: only the bot owner may clear it.
    if (!isGroup && !isOwnerOrSudo && !extra.fromMe) {
        return extra.reply(`❌ Only the bot owner can ${verb} DM chats.`);
    }
    return onAllow();
}

const clearchat = {
    name: 'clearchat',
    // 'deletechat' intentionally removed: it is its own destructive command now.
    aliases: ['clearconversation'],
    description: 'Clear all messages from this chat but keep the chat itself (app state)',
    usage: '.clearchat',
    ownerOnly: false,
    groupOnly: false,

    async execute(sock, msg, args, extra = {}) {
        const chatId = extra.from || msg.key?.remoteJid;
        const reply = extra.reply;
        if (!chatId) return reply('❌ Could not resolve this chat.');

        return guard(chatId, extra, 'clear', async () => {
            try {
                const result = await applyChatPatch(sock, chatId, { clear: true });
                if (!result.ok) return reply(explain(result.reason));

                return reply('_To remove the chat itself_ use .deletechat.');
            } catch (err) {
                return reply(`❌ Failed to clear this chat.\n\n_${err?.message || 'unknown error'}_`);
            }
        });
    },
};

module.exports = clearchat;
