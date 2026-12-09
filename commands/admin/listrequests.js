'use strict';

module.exports = {
    name: 'listrequests',
    aliases: ['joinrequests', 'listjoinrequests', 'pendingrequests'],
    category: 'admin',
    description: 'List pending join requests in the group',
    usage: '.listrequests',
    groupOnly: true,
    adminOnly: true,
    botAdminNeeded: true,

    async execute(sock, msg, args, extra) {
        const { from, isGroup, isAdmin, isOwner, isBotAdmin, reply } = extra;

        if (!isGroup) return reply('❌ This command only works in groups.');
        if (!isBotAdmin) return reply('❌ The bot must be an admin to list join requests.');
        if (!isAdmin && !isOwner) return reply('❌ Only group admins can use this command.');

        try {
            const pendingRequests = await sock.groupRequestParticipantsList(from);
            if (!Array.isArray(pendingRequests) || pendingRequests.length === 0) {
                return reply('📭 No pending join requests in this group.');
            }

            const entries = pendingRequests.map((request, index) => {
                const jid = typeof request?.jid === 'string' ? request.jid : '';
                if (!jid || !jid.includes('@')) throw new Error('Invalid participant data');
                return { jid, line: `${index + 1}. @${jid.split('@')[0]}` };
            });

            const list = entries.map(entry => entry.line).join('\n');
            const text = `📋 *PENDING JOIN REQUESTS*\n\n📊 Total: *${entries.length}* request(s)\n\n${list}\n\n_Use the group approval or rejection commands to manage requests._`;
            await sock.sendMessage(from, { text, mentions: entries.map(entry => entry.jid) }, { quoted: msg });
        } catch (error) {
            console.error('[listrequests] failed to list requests:', error.message || error);
            return reply('❌ Failed to list join requests. Please try again later.');
        }
    }
};
