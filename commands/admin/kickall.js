'use strict';

function normalizeJid(value) {
    if (typeof value !== 'string') return '';
    const jid = value.trim().toLowerCase();
    const at = jid.lastIndexOf('@');
    if (at <= 0) return '';
    const local = jid.slice(0, at).split(':')[0];
    const domain = jid.slice(at + 1);
    return local && domain ? `${local}@${domain}` : '';
}

function participantJids(participant) {
    return [participant?.id, participant?.jid, participant?.phoneNumber, participant?.lid]
        .map(normalizeJid)
        .filter(Boolean);
}

module.exports = {
    name: 'kickall',
    aliases: ['kickeveryone', 'removeall'],
    category: 'admin',
    ownerOnly: true,
    description: 'Remove all regular members from a group while keeping admins, the bot, and the command sender safe.',
    usage: '.kickall --confirm [announcement message]',

    async execute(sock, msg, args, extra = {}) {
        const { from, sender, isGroup, isOwner, isAdmin, isBotAdmin, reply, react } = extra;
        const say = typeof reply === 'function'
            ? reply
            : (text) => sock.sendMessage(from || msg.key?.remoteJid, { text }, { quoted: msg });

        if (!isGroup) return say('❌ This command only works in groups.');
        if (isOwner !== true && isAdmin !== true) {
            return say('❌ Only a group admin or bot owner can use this command.');
        }
        if (isBotAdmin !== true) return say('❌ The bot must be a group admin.');

        const commandArgs = Array.isArray(args) ? args : [];
        if (String(commandArgs[0] || '').toLowerCase() !== '--confirm') {
            return say('⚠️ This removes every regular member. To proceed, run: .kickall --confirm [optional announcement]');
        }
        const announcement = commandArgs.slice(1).join(' ').trim();
        if (announcement.length > 1000) {
            return say('❌ Announcement is too long (maximum 1000 characters).');
        }

        const chatId = from || msg.key?.remoteJid;
        if (!chatId) return say('❌ Could not identify this group.');

        const senderIds = [
            sender,
            msg.key?.participant,
            msg.key?.participantAlt,
        ].map(normalizeJid).filter(Boolean);
        const botIds = [
            sock.user?.id,
            sock.user?.lid,
            sock.user?.phoneNumber,
        ].map(normalizeJid).filter(Boolean);
        if (!senderIds.length || !botIds.length) {
            return say('❌ Cannot safely identify the command sender or bot account; no members were removed.');
        }
        const protectedIds = new Set([...senderIds, ...botIds]);

        try {
            const metadata = await sock.groupMetadata(chatId);
            const participants = metadata?.participants;
            if (!Array.isArray(participants) || participants.length === 0) {
                return say('❌ Could not safely read the group member list; no members were removed.');
            }

            const targets = participants.filter((participant) => {
                if (!participant || participant.admin || participant.isAdmin === true || participant.isSuperAdmin === true) {
                    return false;
                }
                const ids = participantJids(participant);
                if (!ids.length || ids.some((jid) => protectedIds.has(jid))) return false;
                return true;
            });

            if (targets.length === 0) {
                return say('ℹ️ Nobody eligible to remove; admins, the bot, and you are kept.');
            }

            if (announcement) {
                await sock.sendMessage(chatId, { text: announcement }, { quoted: msg });
            }

            const targetJids = targets.map((participant) =>
                [participant.id, participant.jid, participant.phoneNumber, participant.lid]
                    .find((value) => typeof value === 'string' && normalizeJid(value))
            );
            await sock.groupParticipantsUpdate(chatId, targetJids, 'remove');
            if (typeof react === 'function') {
                try { await react('✅'); } catch { /* Reaction is best-effort after a successful removal. */ }
            }
            return say(`✅ Kickall complete: removed ${targetJids.length} regular member${targetJids.length === 1 ? '' : 's'} from ${metadata.subject || 'this group'}. Group admins, the bot, and you were kept.`);
        } catch (error) {
            console.error('[kickall] group removal failed:', error?.message || error);
            if (typeof react === 'function') {
                try { await react('❌'); } catch { /* Ignore reaction failure. */ }
            }
            return say('❌ Kickall failed. No success is reported; check the bot’s group permissions and try again.');
        }
    },
};
