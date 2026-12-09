'use strict';

const database = require('../../database');

module.exports = {
    name: 'permission',
    aliases: ['grouppermission', 'gcpermission', 'groupedit'],
    category: 'admin',
    description: 'Set who can edit group information',
    usage: '.permission admins|all',
    groupOnly: true,
    adminOnly: true,
    botAdminNeeded: true,

    async execute(sock, msg, args, extra = {}) {
        const { from, isGroup, isAdmin, isOwner, isBotAdmin, prefix, reply, react } = extra;
        const setting = (args || []).join(' ').trim().toLowerCase();
        const commandPrefix = prefix || '.';

        if (!isGroup || typeof from !== 'string' || !from.endsWith('@g.us')) {
            return reply('❌ This command only works in groups.');
        }
        if (!isBotAdmin) return reply('❌ The bot must be an admin in this group.');
        if (!isAdmin && !isOwner) {
            return reply('❌ You must be a group admin to change group permissions.');
        }
        if (!setting) {
            return reply(
                `🔐 *Group Information Permissions*\n\n` +
                `• \`${commandPrefix}permission admins\` — only admins can edit group info\n` +
                `• \`${commandPrefix}permission all\` — all members can edit group info`
            );
        }

        const adminsOnly = ['admin', 'admins', 'locked', 'lock'].includes(setting);
        const allMembers = ['all', 'members', 'unlocked', 'unlock'].includes(setting);
        if (!adminsOnly && !allMembers) {
            if (typeof react === 'function') {
                try { await react('❌'); } catch (_) {}
            }
            return reply(`❌ Choose \`${commandPrefix}permission admins\` or \`${commandPrefix}permission all\`.`);
        }

        const mode = adminsOnly ? 'locked' : 'unlocked';
        try {
            await sock.groupSettingUpdate(from, mode);
        } catch (error) {
            console.error('[permission] WhatsApp setting failed:', error?.message || error);
            if (typeof react === 'function') {
                try { await react('❌'); } catch (_) {}
            }
            return reply('❌ Failed to update group information permissions. Check the bot’s admin status and try again.');
        }

        try {
            database.updateGroupSettings(from, { groupInfoPermission: mode });
        } catch (error) {
            console.error('[permission] database persistence failed:', error?.message || error);
            return reply('⚠️ WhatsApp changed group permissions, but the bot could not save them to the database.');
        }

        if (typeof react === 'function') {
            try { await react('✅'); } catch (_) {}
        }
        return reply(adminsOnly
            ? '🔐 Group information can now be edited by *admins only*. The setting was saved to the database.'
            : '🔓 Group information can now be edited by *all members*. The setting was saved to the database.');
    }
};
