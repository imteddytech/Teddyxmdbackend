'use strict';

const { loadSettings, saveSettings } = require('../../database');

module.exports = {
  name: 'autogroupstatusview',
  category: 'owner',
  description: 'Auto-view statuses posted by members of groups the bot belongs to',
  usage: '.autogroupstatusview <on|off|get>',
  ownerOnly: true,

  async execute(sock, msg, args = [], extra = {}) {
    try {
      const settings = loadSettings();
      const action = String(args[0] || 'get').toLowerCase();
      if (action === 'on' || action === 'off') {
        settings.groupView = action === 'on';
        saveSettings(settings);
        return extra.reply(`👁️ Group-member status auto-view: *${action.toUpperCase()}*`);
      }
      if (action === 'get' || action === 'status') {
        return extra.reply(`👁️ Group-member status auto-view: *${settings.groupView ? 'ON' : 'OFF'}*`);
      }
      return extra.reply('Usage: .autogroupstatusview <on|off|get>');
    } catch (error) {
      return extra.reply(`Could not update group status view: ${error.message}`);
    }
  },
};
