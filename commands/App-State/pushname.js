/**
 * pushname — app-state `regular_high.setting_pushName`.
 *
 *   { pushNameSetting: 'New Name' }
 *
 * This is the name shown in the chat-list preview of people who have NOT saved
 * your number. It is not the bot's profile name (`updateProfileName`) and not
 * the group participant name — those are separate operations.
 *
 * Takes no lastMessages: it is an account setting, not a chat mutation.
 */

const { applyChatPatch, explain } = require('../../utils/appState/chatPatch');

const MAX_LEN = 25; // WhatsApp's own limit for a push name

const pushname = {
    name: 'pushname',
    aliases: ['setpushname'],
    description: 'Change the push name people see when they have not saved you (app state)',
    usage: '.pushname <new name>',
    ownerOnly: true,
    groupOnly: false,

    async execute(sock, msg, args, extra = {}) {
        const reply = extra.reply;
        const chatId = extra.from || msg.key?.remoteJid;

        // The name is whatever follows the command, spaces included.
        const raw = Array.isArray(args) ? args.join(' ') : String(args || '');
        const name = raw.trim();

        if (!name) {
            return reply(
                '❌ *Give the new push name.*\n\n' +
                    '*Usage:* `.pushname TEDDY-XMD-ULTRA`\n\n' +
                    `_Max ${MAX_LEN} characters._\n` +
                    '_This is the name shown to people who have not saved your number._',
            );
        }

        if (name.length > MAX_LEN) {
            return reply(`❌ Too long — ${name.length}/${MAX_LEN} characters.`);
        }

        try {
            const result = await applyChatPatch(sock, chatId, { pushNameSetting: name });
            if (!result.ok) return reply(explain(result.reason));

            return reply(`✅ Push name set: ${name}`);
        } catch (err) {
            return reply(`❌ Failed to change the push name.\n\n_${err?.message || 'unknown error'}_`);
        }
    },
};

module.exports = pushname;
