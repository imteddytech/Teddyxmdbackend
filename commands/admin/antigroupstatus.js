'use strict';

const database = require(require('path').join(global.__CORE__, 'database'));
const VALID_ACTIONS = new Set(['delete', 'warn', 'kick']);

function configurationText(groupJid) {
    const settings = database.getGroupSettings(groupJid);
    const enabled = settings.antigroupstatus === true;
    const action = VALID_ACTIONS.has(String(settings.antigroupstatusAction || '').toLowerCase())
        ? String(settings.antigroupstatusAction).toLowerCase()
        : 'delete';
    const actionDetails = action === 'warn'
        ? 'Delete the status post, warn the member, and kick after the configured warning limit.'
        : action === 'kick'
            ? 'Delete the status post and immediately kick the member.'
            : 'Delete the status post without warning or kicking.';
    return `🛡️ *Anti-group-status protection*\n\n` +
        `Status: *${enabled ? 'ON' : 'OFF'}*\n` +
        `Action: *${action}*\n` +
        `${actionDetails}\n\n` +
        `Usage:\n` +
        `• .antigroupstatus on | off\n` +
        `• .antigroupstatus set delete | warn | kick\n` +
        `• .antigroupstatus get\n` +
        `Aliases: .antigstatus, .antigrouppost`;
}

module.exports = {
    name: 'antigroupstatus',
    aliases: ['antigstatus', 'antigrouppost'],
    category: 'admin',
    description: 'Protect the group from non-admin status posts (delete, warn, or kick)',
    usage: '.antigroupstatus on | off | set delete|warn|kick | get',
    groupOnly: true,
    adminOnly: true,
    botAdminNeeded: true,
    async execute(sock, msg, args = [], extra = {}) {
        const groupJid = extra.from;
        if (!groupJid) return extra.reply('❌ Could not identify this group.');

        const command = String(args[0] || 'get').trim().toLowerCase();
        if (command === 'get' || command === 'status' || command === 'help') {
            return extra.reply(configurationText(groupJid));
        }
        if (command === 'on') {
            database.updateGroupSettings(groupJid, { antigroupstatus: true });
            return extra.reply('✅ Anti-group-status protection is ON.');
        }
        if (command === 'off') {
            database.updateGroupSettings(groupJid, { antigroupstatus: false });
            return extra.reply('✅ Anti-group-status protection is OFF.');
        }
        if (command === 'set') {
            const action = String(args[1] || '').trim().toLowerCase();
            if (!VALID_ACTIONS.has(action)) {
                return extra.reply('⚠️ Choose an action: `.antigroupstatus set delete`, `warn`, or `kick`.');
            }
            database.updateGroupSettings(groupJid, {
                antigroupstatus: true,
                antigroupstatusAction: action
            });
            const detail = action === 'warn'
                ? 'Posts will be deleted and members warned; reaching the warning limit removes them.'
                : action === 'kick'
                    ? 'Posts will be deleted and the member removed immediately.'
                    : 'Posts will be deleted; no warning or removal is applied.';
            return extra.reply(`✅ Anti-group-status action set to *${action}* and protection turned ON.\n${detail}`);
        }
        return extra.reply('⚠️ Use `.antigroupstatus on`, `off`, `set delete|warn|kick`, or `get`.');
    }
};
