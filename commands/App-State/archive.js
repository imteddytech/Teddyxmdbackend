/**
 * archive / unarchive — app-state `regular.archive`.
 *
 * Archive is one of the three operations with no server-side equivalent: the
 * change exists only as an encrypted app-state patch. If it does not upload, the
 * chat stays unarchived on every device and nothing reports an error.
 *
 * Archive REQUIRES lastMessages — WhatsApp reconciles the archive against the
 * newest message in the chat. chatPatch refuses to send the patch without one.
 */

const { applyChatPatch, explain } = require('../../utils/appState/chatPatch');

function makeArchiveCommand(shouldArchive) {
    const name = shouldArchive ? 'archive' : 'unarchive';

    return {
        name,
        aliases: shouldArchive ? ['arch'] : ['unarch'],
        description: shouldArchive
            ? 'Archive the current chat (app state)'
            : 'Unarchive the current chat (app state)',
        usage: `.${name}`,
        ownerOnly: false,
        groupOnly: false,

        async execute(sock, msg, args, extra = {}) {
            const chatId = extra.from || msg.key?.remoteJid;
            const reply = extra.reply;

            if (!chatId) return reply('❌ Could not resolve this chat.');

            try {
                const result = await applyChatPatch(sock, chatId, { archive: shouldArchive });
                if (!result.ok) return reply(explain(result.reason));

                return reply(shouldArchive ? '📥 Chat archived.' : '📤 Chat unarchived.');
            } catch (err) {
                return reply(
                    `❌ Failed to ${shouldArchive ? 'archive' : 'unarchive'} this chat.\n\n_${err?.message || 'unknown error'}_`,
                );
            }
        },
    };
}

module.exports = [makeArchiveCommand(true), makeArchiveCommand(false)];
