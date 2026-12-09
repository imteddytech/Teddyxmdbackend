/**
 * markread / markunread — app-state `regular.read`.
 *
 *   { markRead: true|false, lastMessages: [...] }   lastMessages REQUIRED
 *
 * markRead is one of the operations that cannot be sent without a lastMessages
 * array — it reconciles the read state against the chat's newest message.
 *
 * `.markread` is a true no-op for the reader in practice (you already read it by
 * sending the command), but it clears the green unread badge on your other
 * devices. `.markunread` is the genuinely useful one: it puts the chat back to
 * unread so it stands out later.
 */

const { applyChatPatch, explain } = require('../../utils/appState/chatPatch');

function makeMarkCommand(shouldMarkRead) {
    const name = shouldMarkRead ? 'markread' : 'markunread';

    return {
        name,
        aliases: shouldMarkRead ? ['readchat'] : ['unread', 'unreadchat'],
        description: shouldMarkRead
            ? 'Mark this chat read on all your devices (app state)'
            : 'Mark this chat unread so it stands out (app state)',
        usage: `.${name}`,
        ownerOnly: false,
        groupOnly: false,

        async execute(sock, msg, args, extra = {}) {
            const chatId = extra.from || msg.key?.remoteJid;
            const reply = extra.reply;
            if (!chatId) return reply('❌ Could not resolve this chat.');

            try {
                const result = await applyChatPatch(sock, chatId, { markRead: shouldMarkRead });
                if (!result.ok) return reply(explain(result.reason));

                return reply(shouldMarkRead ? '✅ Chat marked read.' : '🟢 Chat marked unread.');
            } catch (err) {
                return reply(
                    `❌ Failed to mark this chat ${shouldMarkRead ? 'read' : 'unread'}.\n\n_${err?.message || 'unknown error'}_`,
                );
            }
        },
    };
}

// .markread removed on request. .markunread stays: marking a chat unread is
// the genuinely useful direction, since reading happens by reading.
module.exports = makeMarkCommand(false);
