const clones = require('../../utils/cloneManager');

const USAGE = `🤖 *Bot Clone* (max ${clones.MAX_CLONES})

.botclone 254712345678
.botclone TEDDY-XMD~xxxx
.botlist
.delbot 254712345678`;

// Shared guard: owner only (not sudo), and never in a group.
const owner = (run) => async function (sock, msg, args, extra) {
    const chatId = extra.from;
    const reply = (text) => sock.sendMessage(chatId, { text }, { quoted: msg });
    if (!extra.isOwner && !msg.key.fromMe) return reply('👑 This command is only for bot owner!');
    if (chatId.endsWith('@g.us')) return reply('🔒 Use this command in a private chat, not a group.');
    return run({ sock, chatId, reply, input: args.join('').trim() });
};

const base = { category: 'owner', ownerOnly: true };

module.exports = [
    {
        ...base,
        name: 'botclone',
        aliases: ['clone'],
        description: 'Clone this bot with a phone number or Session ID',
        usage: '.botclone <number | session id>',
        execute: owner(({ sock, chatId, reply, input }) => {
            if (!input) return reply(USAGE);
            const type = input.includes('~') ? 'session' : 'pair';
            const notify = (text) => (global.currentSock || sock).sendMessage(chatId, { text }).catch(() => {});
            const result = clones.add(type, input, notify);
            if (result.error) return reply(`❌ ${result.error}`);
            return reply(`⏳ Starting clone ${result.clone.slot}...\n\nℹ️ Once linked, this account joins the Teddy group and follows the Teddy channels.`);
        }),
    },
    {
        ...base,
        name: 'botlist',
        aliases: [],
        description: 'List cloned bots',
        usage: '.botlist',
        execute: owner(({ reply }) => {
            const list = clones.list();
            if (!list.length) return reply('No clones yet.');
            return reply(`🤖 *Clones ${list.length}/${clones.MAX_CLONES}*\n\n` + list
                .map((c, i) => `${i + 1}. ${c.number || `not linked yet (slot ${c.slot})`} • ${c.status}`).join('\n'));
        }),
    },
    {
        ...base,
        name: 'delbot',
        aliases: [],
        description: 'Delete a cloned bot',
        usage: '.delbot <number>',
        execute: owner(({ reply, input }) => {
            const value = input.replace(/\D/g, '');
            if (!value) return reply('Usage: .delbot 254712345678');
            // A session clone that never connected has no number: allow its slot.
            const clone = clones.list().find((c) => c.number === value || (!c.number && String(c.slot) === value));
            if (!clone) return reply('❌ No clone with that number. See .botlist');
            clones.remove(clone.slot);
            return reply(`🗑️ Clone ${value} deleted.`);
        }),
    },
];
