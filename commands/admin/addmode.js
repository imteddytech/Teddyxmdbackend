'use strict';

const database = require('../../database');

module.exports = {
    name: 'addmode',
    aliases: ['memberaddmode', 'groupaddmode'],
    category: 'admin',
    description: 'Set who can add group members',
    usage: '.addmode admins|all',
    groupOnly: true,
    adminOnly: true,
    botAdminNeeded: true,

    async execute(sock, msg, args, extra = {}) {
        const { from, isGroup, isAdmin, isOwner, isBotAdmin, prefix, reply, react } = extra;

        if (!isGroup || typeof from !== 'string' || !from.endsWith('@g.us')) {
            return reply('❌ This command only works in groups.');
        }
        if (!isBotAdmin) return reply('❌ Bot is not an admin in this group.');
        if (!isAdmin && !isOwner) {
            return reply('❌ You must be a group admin to change member-add mode.');
        }

        const option = (args || []).join(' ').trim().toLowerCase();
        const adminsOnly = ['admin', 'admins', 'admin_add'].includes(option);
        const allMembers = ['all', 'members', 'all_member_add'].includes(option);
        if (!adminsOnly && !allMembers) {
            const commandPrefix = prefix || '.';
            return reply(
                `👥 *Member Add Mode*\n\n` +
                `• \`${commandPrefix}addmode admins\` — only admins can add members\n` +
                `• \`${commandPrefix}addmode all\` — all members can add members`
            );
        }

        const mode = adminsOnly ? 'admin_add' : 'all_member_add';
        try {
            await sock.groupMemberAddMode(from, mode);
        } catch (error) {
            console.error('[addmode] WhatsApp setting failed:', error?.message || error);
            if (typeof react === 'function') {
                try { await react('❌'); } catch (_) {}
            }
            return reply('❌ Failed to update member-add mode.');
        }

        try {
            database.updateGroupSettings(from, { memberAddMode: mode });
        } catch (error) {
            console.error('[addmode] database persistence failed:', error?.message || error);
            return reply('⚠️ WhatsApp changed the member-add mode, but the bot could not save it to the database.');
        }

        if (typeof react === 'function') {
            try { await react('✅'); } catch (_) {}
        }
        return reply(adminsOnly
            ? '✅ Only *admins* can now add members. This setting was saved to the database.'
            : '✅ *All members* can now add members. This setting was saved to the database.');
    }
};
