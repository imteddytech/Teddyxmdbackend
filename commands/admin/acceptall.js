'use strict';

module.exports = {
    name: 'acceptall',
    aliases: ['approveall'],
    category: 'admin',
    description: 'Accept all pending join requests in the group after confirmation',
    usage: '.acceptall confirm',
    groupOnly: true,
    adminOnly: true,
    botAdminNeeded: true,

    async execute(sock, msg, args, extra) {
        const { from, isGroup, isAdmin, isOwner, isBotAdmin, reply, react } = extra;

        if (!isGroup) return reply('❌ This command only works in groups.');
        if (!isBotAdmin) return reply('❌ The bot must be an admin in this group.');
        if (!isAdmin && !isOwner) return reply('❌ Only a group admin or bot owner can use this command.');
        if (String(args?.[0] || '').toLowerCase() !== 'confirm') {
            return reply('⚠️ This approves every pending join request. To confirm, run: *.acceptall confirm*');
        }

        try {
            const pendingRequests = await sock.groupRequestParticipantsList(from);
            const jids = (Array.isArray(pendingRequests) ? pendingRequests : [])
                .map(request => request?.jid)
                .filter(jid => typeof jid === 'string' && jid.length > 0);

            if (jids.length === 0) return reply('📭 No pending join requests in this group.');

            await sock.groupRequestParticipantsUpdate(from, jids, 'approve');
            if (typeof react === 'function') {
                try { await react('✅'); } catch (_) { /* reaction is optional */ }
            }
            return reply(`✅ Successfully approved *${jids.length}* pending join request(s).`);
        } catch (error) {
            if (typeof react === 'function') {
                try { await react('❌'); } catch (_) { /* reaction is optional */ }
            }
            return reply('❌ Failed to accept the pending join requests. Please try again later.');
        }
    }
};
