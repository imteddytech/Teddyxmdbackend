'use strict';

function parseInviteCode(input = '') {
    const value = String(input).trim();
    const link = value.match(/^(?:https?:\/\/)?chat\.whatsapp\.com\/([A-Za-z0-9_-]+)\/?$/i);
    if (link) return link[1];
    return /^[A-Za-z0-9_-]{10,64}$/.test(value) ? value : null;
}

async function safeReact(react, emoji) {
    if (typeof react !== 'function') return;
    try {
        await react(emoji);
    } catch (_) {
        // Reactions are optional and must not interrupt joining or reporting.
    }
}

module.exports = {
    name: 'joingroup',
    aliases: ['joinlink', 'joininvite', 'acceptlink'],
    category: 'owner',
    ownerOnly: true,
    description: 'Join a group from a WhatsApp invite link or code.',
    usage: '.joingroup <WhatsApp invite link or code>',

    async execute(sock, msg, args, extra = {}) {
        const { isOwner, reply, react } = extra;

        // ownerOnly is enforced by the dispatcher; keep the permission check here too.
        if (!isOwner) {
            return reply('❌ Only the bot owner can make the bot join a group.');
        }

        const inviteCode = parseInviteCode(Array.isArray(args) ? args.join(' ') : '');
        if (!inviteCode) {
            return reply(
                `❌ Provide a valid WhatsApp group invite link or code.\n\n` +
                `*Usage:* \`${extra.prefix || '.'}joingroup https://chat.whatsapp.com/XXXX\``
            );
        }

        if (typeof sock?.groupAcceptInvite !== 'function') {
            return reply('❌ Group invite joining is unavailable in this bot runtime.');
        }

        try {
            await safeReact(react, '⏳');
            const groupJid = await sock.groupAcceptInvite(inviteCode);
            let groupName = '';
            if (groupJid && typeof sock.groupMetadata === 'function') {
                try {
                    const metadata = await sock.groupMetadata(groupJid);
                    groupName = metadata?.subject || '';
                } catch (_) {
                    // Joining succeeded; group metadata is optional.
                }
            }

            await safeReact(react, '✅');
            return reply(
                `✅ Joined the group successfully.${groupName ? `\n\n📛 *Group:* ${groupName}` : ''}` +
                `${groupJid ? `\n🆔 *Group JID:* \`${groupJid}\`` : ''}`
            );
        } catch (_) {
            await safeReact(react, '❌');
            return reply('❌ Could not join this group. The invite may be expired, revoked, or unavailable.');
        }
    },
};
