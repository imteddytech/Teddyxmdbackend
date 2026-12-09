'use strict';

const database = require('../../database');

module.exports = {
    name: 'listeners',
    aliases: ['protections', 'groupsettings', 'antistatus'],
    category: 'admin',
    description: 'Show active group listeners and protections supported by this bot',
    usage: '.listeners',
    groupOnly: true,
    adminOnly: true,

    async execute(sock, msg, args, extra) {
        const { from, isGroup, isAdmin, isOwner, groupMetadata, prefix, reply } = extra || {};
        if (!isGroup || !from || !String(from).endsWith('@g.us')) {
            return reply('❌ This command only works in groups.');
        }
        if (!isAdmin && !isOwner) {
            return reply('❌ You must be a group admin to use this command.');
        }

        try {
            const settings = database.getGroupSettings(from) || {};
            const enabled = (key) => Boolean(settings[key]);
            const state = (key) => enabled(key) ? 'ON ✅' : 'OFF ❌';
            const icon = (key) => enabled(key) ? '✅' : '❌';
            const pfx = typeof prefix === 'string' && prefix ? prefix : '.';
            const lines = [
                `👂 *Listeners in ${groupMetadata?.subject || 'this group'}*`,
                '',
                `${icon('antipromote')} *Anti-Promote* — ${state('antipromote')}  (${pfx}antipromote on/off)`,
                `${icon('antidemote')} *Anti-Demote* — ${state('antidemote')}  (${pfx}antidemote on/off)`,
                `${icon('antigroupmention')} *Anti-Group-Mention* — ${state('antigroupmention')}  (${pfx}antigroupmention on/off)`,
                `${icon('antigroupcall')} *Anti-Group-Call* — ${state('antigroupcall')}  (${pfx}antigroupcall on/off)`,
                `${icon('welcome')} *Welcome message* — ${state('welcome')}  (${pfx}welcome on/off)`,
                `${icon('goodbye')} *Goodbye message* — ${state('goodbye')}  (${pfx}goodbye on/off)`,
                '',
                '_This list includes only listeners implemented by this bot. Source-only History, Event message, and Anti-Mass-Mention settings are not available here._',
            ];
            return await reply(lines.join('\n'));
        } catch (error) {
            console.error('[listeners] failed to read group settings:', error.message || error);
            return reply('❌ Could not read this group’s listener settings.');
        }
    },
};
