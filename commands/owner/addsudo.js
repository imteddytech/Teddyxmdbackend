const database = require('../../database');
const { resolvePhone, isLidJid, jidUser } = require('../../utils/jidHelper');

async function resolveToPhone(sock, jid, options = {}) {
    const phone = await resolvePhone(sock, jid, options);
    const digits = phone ? String(phone).replace(/\D/g, '') : '';
    return digits.length >= 7 ? digits : null;
}

module.exports = {
    name: 'addsudo',
    aliases: ['addmod', 'setsudo'],
    category: 'owner',
    description: 'Add a sudo (moderator) user by mention or phone number, including users with hidden numbers',
    usage: '.addsudo @user or .addsudo number',
    ownerOnly: true,

    async execute(sock, msg, args, extra) {
        const { from, reply, react, groupMetadata } = extra;
        const contextInfo = msg.message?.extendedTextMessage?.contextInfo || {};
        const mentioned = contextInfo.mentionedJid || [];
        const quoted = contextInfo.participant || contextInfo.participantAlt || contextInfo.participantPn;

        let targetJid = mentioned[0] || quoted || null;
        let altJid = null;

        if (targetJid && targetJid === quoted) {
            altJid = contextInfo.participantAlt || contextInfo.participantPn || null;
        } else if (targetJid && targetJid === mentioned[0]) {
            const alternates = contextInfo.mentionedJidAlt || contextInfo.mentionedJidPn || [];
            altJid = Array.isArray(alternates) ? alternates[0] : alternates;
        }

        if (!targetJid && args[0]) {
            const num = args[0].replace(/\D/g, '');
            if (num.length >= 7) targetJid = `${num}@s.whatsapp.net`;
        }

        if (!targetJid) {
            return reply(`❌ *Usage:* ${database.getBotSetting('prefix')}addsudo @user or ${database.getBotSetting('prefix')}addsudo 254712345678`);
        }

        const number = await resolveToPhone(sock, targetJid, {
            alt: altJid,
            groupJid: String(from || '').endsWith('@g.us') ? from : null,
            groupMetadata,
        });

        // WhatsApp may intentionally hide the phone number for a LID account.
        // Keep that user manageable by storing the stable LID in a separate namespace.
        const lidUser = isLidJid(targetJid) ? jidUser(targetJid) : null;
        const lidModeratorId = lidUser ? `lid:${lidUser}` : null;
        const moderatorId = (lidModeratorId && database.isModerator(lidModeratorId))
            ? lidModeratorId
            : number || lidModeratorId;

        if (!moderatorId) {
            const rawId = targetJid.split('@')[0].split(':')[0];
            return reply(`❌ Could not identify @${rawId}. Mention the person in a group, or provide their phone number directly.`);
        }

        if (database.isModerator(moderatorId)) {
            return reply(number
                ? `⚠️ @${number} is already a sudo user.`
                : '⚠️ This WhatsApp account is already a sudo user.');
        }

        database.addModerator(moderatorId);
        await react('✅');

        if (number) {
            const mentionJid = `${number}@s.whatsapp.net`;
            return sock.sendMessage(from, {
                text: `✅ *@${number}* has been added as a sudo user.\n\nThey can now use moderator-level commands.`,
                mentions: [mentionJid]
            }, { quoted: msg });
        }

        return reply('✅ Sudo access added for the mentioned WhatsApp account. Its phone number is private, so access is linked to its LID identity.');
    }
};
