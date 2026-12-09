const database = require('../../database');
const { resolvePhone, isLidJid, jidUser } = require('../../utils/jidHelper');

async function resolveToPhone(sock, jid, options = {}) {
    const phone = await resolvePhone(sock, jid, options);
    const digits = phone ? String(phone).replace(/\D/g, '') : '';
    return digits.length >= 7 ? digits : null;
}

module.exports = {
    name: 'removesudo',
    aliases: ['delsudo', 'removemod', 'delmod'],
    category: 'owner',
    description: 'Remove a sudo (moderator) user, or all at once',
    usage: '.removesudo @user | number | all',
    ownerOnly: true,

    async execute(sock, msg, args, extra) {
        const { from, reply, react, groupMetadata } = extra;

        if (args[0]?.toLowerCase() === 'all') {
            const mods = database.getModerators();
            if (!mods || mods.length === 0) return reply('📭 There are no sudo users to remove.');
            for (const id of mods) database.removeModerator(id);
            await react('🗑️');
            return reply(`✅ *All sudo users removed.*\n\n*Cleared:* ${mods.length} user${mods.length !== 1 ? 's' : ''}`);
        }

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
            const digits = args[0].replace(/\D/g, '');
            if (digits.length >= 7) targetJid = `${digits}@s.whatsapp.net`;
        }

        if (!targetJid) {
            return reply(`❌ *Usage:*\n${database.getBotSetting('prefix')}removesudo @user\n${database.getBotSetting('prefix')}removesudo 254712345678\n${database.getBotSetting('prefix')}removesudo all`);
        }

        const number = await resolveToPhone(sock, targetJid, {
            alt: altJid,
            groupJid: String(from || '').endsWith('@g.us') ? from : null,
            groupMetadata,
        });
        const lidUser = isLidJid(targetJid) ? jidUser(targetJid) : null;
        const lidModeratorId = lidUser ? `lid:${lidUser}` : null;
        const moderatorId = (lidModeratorId && database.isModerator(lidModeratorId))
            ? lidModeratorId
            : number || lidModeratorId;

        if (!moderatorId) {
            return reply('❌ Could not identify that account. Mention the person in a group or provide their phone number.');
        }

        if (!database.isModerator(moderatorId)) {
            return reply(number ? `⚠️ @${number} is not a sudo user.` : '⚠️ This WhatsApp account is not a sudo user.');
        }

        database.removeModerator(moderatorId);
        await react('🚫');
        return reply(number
            ? `✅ @${number} has been removed from sudo users.`
            : '✅ The mentioned WhatsApp account has been removed from sudo users.');
    }
};
