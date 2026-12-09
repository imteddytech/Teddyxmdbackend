/**
 * pin / unpin — app-state `regular.pin`, for the *chat itself*.
 *
 * Note the distinction, because the names collide in WhatsApp's own UI:
 *
 *   .pin      (this file)  →  pins the CHAT in your chat list   (app state)
 *   .pinmsg   (utility/)   →  pins a MESSAGE inside a chat      (message node)
 *
 * They are completely different operations. This one is app-state and carries no
 * `lastMessages`; `.pinmsg` is a `pinInChatMessage` and never touches sync keys.
 */

const { applyChatPatch, explain } = require('../../utils/appState/chatPatch');

function makePinCommand(shouldPin) {
    const name = shouldPin ? 'pin' : 'unpin';

    return {
        name,
        aliases: shouldPin ? ['pinchat'] : ['unpinchat'],
        description: shouldPin
            ? 'Pin this chat to the top of your chat list (app state)'
            : 'Unpin this chat from the top of your chat list (app state)',
        usage: `.${name}`,
        ownerOnly: false,
        groupOnly: false,

        async execute(sock, msg, args, extra = {}) {
            const chatId = extra.from || msg.key?.remoteJid;
            const reply = extra.reply;

            if (!chatId) return reply('❌ Could not resolve this chat.');

            try {
                // No lastMessages: pin is a pure chat-metadata patch.
                const result = await applyChatPatch(sock, chatId, { pin: shouldPin });
                if (!result.ok) return reply(explain(result.reason));

                return reply(shouldPin ? '📌 Chat pinned.' : '📍 Chat unpinned.');
            } catch (err) {
                return reply(
                    `❌ Failed to ${shouldPin ? 'pin' : 'unpin'} this chat.\n\n_${err?.message || 'unknown error'}_`,
                );
            }
        },
    };
}

module.exports = [makePinCommand(true), makePinCommand(false)];
