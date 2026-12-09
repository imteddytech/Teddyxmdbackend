/**
 * Pin / Unpin Message Commands
 *
 * Both travel as a normal `pinInChatMessage` — the same node WhatsApp's own
 * "Pin" produces. This is not an app-state patch: no sync key, no collection
 * version, so it works on the stock library.
 *
 * The duration is carried in `messageContextInfo.messageAddOnDurationInSecs`,
 * which the library fills from the `time` we pass.
 */

const { getQuotedKey } = require('../../utils/viewOnce/quotedMessageKey');

// ── Durations ─────────────────────────────────────────────────────────────────

const DURATIONS = {
    '24h': { seconds: 86400, label: '24 hours' },
    '1d': { seconds: 86400, label: '24 hours' },
    '7d': { seconds: 604800, label: '7 days' },
    '30d': { seconds: 2592000, label: '30 days' },
};

const NO_QUOTE = (verb) =>
    `❌ *Reply to the message you want ${verb}.*\n\n` +
    `*Usage:* _${verb === 'pinned' ? '.pinmsg' : '.unpinmsg'}_ (as a reply)\n\n` +
    '_In a group, the bot needs to be an admin._';

// ── Commands ──────────────────────────────────────────────────────────────────

const pinMsg = {
    name: 'pinmsg',
    aliases: ['pinmessage'],
    category: 'utility',
    description: 'Pin a quoted message in a chat or group',
    usage: '.pinmsg [24h|7d|30d] (reply to a message)',

    async execute(sock, msg, args, extra) {
        const jid = extra.from;
        const raw = (args[0] || '').toLowerCase();

        if (raw && !DURATIONS[raw]) {
            return extra.reply(
                `❌ Unknown duration *${args[0]}*.\n\n` +
                '*Usage:* reply to a message with one of:\n' +
                '  _.pinmsg 24h_ → pin for 24 hours\n' +
                '  _.pinmsg 7d_ → pin for 7 days\n' +
                '  _.pinmsg 30d_ → pin for 30 days\n' +
                '  _.pinmsg_ → 7 days by default'
            );
        }

        const duration = DURATIONS[raw || '7d'];
        const quotedKey = await getQuotedKey(sock, msg, jid);
        if (!quotedKey) return extra.reply(NO_QUOTE('pinned'));

        await extra.react('📌');

        try {
            await sock.sendMessage(jid, {
                pin: quotedKey,
                type: 1, // PIN_FOR_ALL
                time: duration.seconds,
            });

            await extra.react('✅');
            await extra.reply(
                `📌 *Message Pinned*\n\n` +
                `Duration: *${duration.label}*\n\n` +
                '_Reply to it with_ *.unpinmsg* _to remove the pin._'
            );
        } catch (err) {
            console.error('[pinmsg]', err.message);
            await extra.react('❌');
            const admin = jid.endsWith('@g.us') ? ' Make sure the bot is an admin in this group.' : '';
            await extra.reply(`❌ Failed to pin message.${admin}\n\n_${err.message}_`);
        }
    },
};

const unpinMsg = {
    name: 'unpinmsg',
    aliases: ['unpinmessage'],
    category: 'utility',
    description: 'Unpin a quoted message in a chat or group',
    usage: '.unpinmsg (reply to the pinned message)',

    async execute(sock, msg, args, extra) {
        const jid = extra.from;

        const quotedKey = await getQuotedKey(sock, msg, jid);
        if (!quotedKey) return extra.reply(NO_QUOTE('unpinned'));

        await extra.react('📌');

        try {
            await sock.sendMessage(jid, {
                pin: quotedKey,
                type: 2, // UNPIN_FOR_ALL
                time: 0,
            });

            await extra.react('✅');
            await extra.reply(
                '📌 *Message Unpinned*\n\n' +
                'The message is no longer pinned in this chat.\n\n' +
                '_Reply to a message with_ *.pinmsg* _to pin it again._'
            );
        } catch (err) {
            console.error('[unpinmsg]', err.message);
            await extra.react('❌');
            const admin = jid.endsWith('@g.us') ? ' Make sure the bot is an admin in this group.' : '';
            await extra.reply(`❌ Failed to unpin message.${admin}\n\n_${err.message}_`);
        }
    },
};

module.exports = [pinMsg, unpinMsg];
