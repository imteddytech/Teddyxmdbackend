'use strict';

const database = require('../../database');

module.exports = {
    name: 'antiall',
    aliases: ['lockdown', 'noall'],
    category: 'admin',
    description: 'Lock group messages from non-admin members',
    usage: '.antiall on | off | status',
    groupOnly: true,
    adminOnly: true,

    async execute(sock, msg, args, extra = {}) {
        const { from, reply } = extra;
        const prefix = extra.prefix || '.';
        const sub = (args?.[0] || 'status').toLowerCase();

        if (!extra.isGroup || typeof from !== 'string' || !from.endsWith('@g.us')) {
            return reply('❌ This command can only be used in a group.');
        }
        if (!extra.isAdmin && !extra.isOwner) {
            return reply('❌ Only a group admin or bot owner can change Anti-All settings.');
        }
        if (!['on', 'off', 'status'].includes(sub)) {
            return reply(`⚠️ Usage: ${prefix}antiall on | off | status`);
        }

        try {
            const enabled = database.getGroupSettings(from).antiall === true;

            if (sub === 'status') {
                return reply(
                    `🔒 *Anti-All*\nStatus: ${enabled ? '🟢 ON' : '🔴 OFF'}\n\n` +
                    `*Usage:*\n` +
                    `• \`${prefix}antiall on\` — lock messages from non-admin members\n` +
                    `• \`${prefix}antiall off\` — unlock the group`
                );
            }

            if (sub === 'on') {
                if (!extra.isBotAdmin) {
                    return reply('❌ I need to be a group admin to delete messages. Make me an admin before enabling Anti-All.');
                }
                database.updateGroupSettings(from, { antiall: true });
                return reply(`✅ *Anti-All ENABLED.* Messages from non-admin members will be deleted while this is on. Group admins and the bot owner are exempt. Use \`${prefix}antiall off\` to unlock.`);
            }

            database.updateGroupSettings(from, { antiall: false });
            return reply('❎ *Anti-All DISABLED.* Group messages are no longer restricted by Anti-All.');
        } catch (error) {
            console.error('[antiall] settings update failed:', error.message || error);
            return reply('❌ Could not read or update Anti-All settings. Please try again later.');
        }
    }
};
