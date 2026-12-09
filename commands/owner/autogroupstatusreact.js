'use strict';

const { loadSettings, saveSettings } = require('../../database');

module.exports = {
  name: 'autogroupstatusreact',
  category: 'owner',
  description: 'Auto-react to statuses posted by members of groups the bot belongs to',
  usage: '.autogroupstatusreact <on|off|get>',
  ownerOnly: true,

  async execute(sock, msg, args = [], extra = {}) {
    try {
      const settings = loadSettings();
      const action = String(args[0] || 'get').toLowerCase();
      if (action === 'on' || action === 'off') {
        settings.groupReact = action === 'on';
        saveSettings(settings);
        return extra.reply(`💬 Group-member status auto-react: *${action.toUpperCase()}*`);
      }
      if (action === 'get' || action === 'status') {
        return extra.reply(`💬 Group-member status auto-react: *${settings.groupReact ? 'ON' : 'OFF'}*`);
      }
      return extra.reply('Usage: .autogroupstatusreact <on|off|get>');
    } catch (error) {
      return extra.reply(`Could not update group status reactions: ${error.message}`);
    }
  },
};
