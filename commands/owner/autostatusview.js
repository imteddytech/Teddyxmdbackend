'use strict';

const database = require('../../database');
const stealthMode = require('../../utils/stealthMode');

function statusLine(enabled) {
    const state = enabled ? '🟢 ON' : '🔴 OFF';
    const stealthNote = enabled && stealthMode.isEnabled()
        ? '\n⚠️ Stealth mode is ON, so read receipts are blocked. Use .stealth off to let statuses be marked viewed.'
        : '';
    return `👁️ *AUTO STATUS VIEW*\n━━━━━━━━━━━━\nSTATUS: ${state}${stealthNote}\n━━━━━━━━━━━━`;
}

module.exports = {
    name: 'autostatusview',
    aliases: ['asv', 'viewstatus', 'statusview'],
    category: 'owner',
    description: 'Auto-view WhatsApp statuses',
    usage: '.autostatusview <on/off/get>',
    ownerOnly: true,

    async execute(sock, msg, args = [], extra) {
        try {
            const opt = String(args[0] || '').toLowerCase();
            const enabled = !!database.getBotSetting('autoStatusView');

            if (!opt) {
                return extra.reply(
                    `${statusLine(enabled)}\n` +
                    ` ✧ autostatusview on\n ✧ autostatusview off\n ✧ autostatusview get`
                );
            }

            if (opt === 'on') {
                database.setBotSetting('autoStatusView', true);
                const stealthNote = stealthMode.isEnabled()
                    ? '\n⚠️ Stealth mode is ON and blocks read receipts. Run .stealth off for statuses to be marked viewed.'
                    : '';
                return extra.reply(`👁️ *Auto Status View turned ON*${stealthNote}`);
            }

            if (opt === 'off') {
                database.setBotSetting('autoStatusView', false);
                return extra.reply('👁️ *Auto Status View turned OFF*');
            }

            if (opt === 'get') {
                return extra.reply(statusLine(enabled));
            }

            return extra.reply('⚠️ Use .autostatusview <on/off/get>');
        } catch (error) {
            await extra.reply(`❌ Error: ${error.message}`);
        }
    },
};
