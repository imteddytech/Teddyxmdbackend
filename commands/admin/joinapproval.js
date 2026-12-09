'use strict';

const database = require('../../database');

module.exports = {
    name: 'joinapproval',
    aliases: ['approvalmode', 'joinrequestmode', 'requestapproval'],
    category: 'admin',
    description: 'Enable or disable approval for new join requests.',
    usage: '.joinapproval on|off confirm',
    groupOnly: true,
    adminOnly: true,
    botAdminNeeded: true,

    async execute(sock, msg, args, extra = {}) {
        const { from, isGroup, isAdmin, isOwner, isBotAdmin, prefix, reply, react } = extra;

        if (!isGroup || typeof from !== 'string' || !from.endsWith('@g.us')) {
            return reply('❌ This command only works in groups.');
        }
        if (!isAdmin && !isOwner) {
            return reply('❌ You must be a group admin to change join approval.');
        }
        if (!isBotAdmin) return reply('❌ Bot is not an admin in this group.');

        const option = String(args?.[0] || '').toLowerCase();
        const enabled = ['on', 'enable', 'enabled'].includes(option);
        const disabled = ['off', 'disable', 'disabled'].includes(option);
        if (!enabled && !disabled) {
            return reply(
                `🛡️ *Join Request Approval*\n\n` +
                `• \`${prefix || '.'}joinapproval on confirm\` — require approval for new join requests\n` +
                `• \`${prefix || '.'}joinapproval off confirm\` — disable join request approval\n\n` +
                'The final `confirm` argument is required to change the setting.'
            );
        }
        if (String(args?.[1] || '').toLowerCase() !== 'confirm') {
            return reply(
                `⚠️ This changes group join-request settings. To proceed, run ` +
                `\`${prefix || '.'}joinapproval ${enabled ? 'on' : 'off'} confirm\`.`
            );
        }

        if (typeof sock.groupJoinApprovalMode !== 'function') {
            return reply('❌ This WhatsApp connection does not support join approval mode.');
        }
        try {
            await sock.groupJoinApprovalMode(from, enabled ? 'on' : 'off');
        } catch (error) {
            console.error('[joinapproval] WhatsApp setting failed:', error?.message || error);
            if (typeof react === 'function') {
                try { await react('❌'); } catch (_) {}
            }
            return reply(`❌ Failed to update join approval: ${error?.message || 'unknown error'}`);
        }

        try {
            database.updateGroupSettings(from, { joinApprovalMode: enabled ? 'on' : 'off' });
        } catch (error) {
            console.error('[joinapproval] database persistence failed:', error?.message || error);
            return reply('⚠️ WhatsApp changed join approval, but the bot could not save it to the database.');
        }

        if (typeof react === 'function') {
            try { await react('✅'); } catch (_) {}
        }
        return reply(enabled
            ? '✅ New join requests now require *admin approval*. The setting was saved to the database.'
            : '✅ Join request approval is now *disabled*. The setting was saved to the database.');
    }
};
