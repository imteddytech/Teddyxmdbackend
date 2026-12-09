'use strict';

module.exports = {
  name: 'rejectall',
  aliases: ['declineall', 'rejecteall'],
  category: 'admin',
  description: 'Reject all pending group join requests after confirmation',
  usage: '.rejectall confirm',
  adminOnly: true,

  async execute(sock, msg, args, extra) {
    const { from, isGroup, isAdmin, isOwner, isBotAdmin, reply, react } = extra;

    if (!isGroup || typeof from !== 'string' || !from.endsWith('@g.us')) {
      return reply('❌ This command only works in groups.');
    }
    if (!isAdmin && !isOwner) {
      return reply('❌ You must be a group admin to use this command.');
    }
    if (!isBotAdmin) {
      return reply('❌ The bot must be a group admin to reject join requests.');
    }
    if (String(args?.[0] || '').toLowerCase() !== 'confirm' || args.length !== 1) {
      return reply('⚠️ This rejects every pending join request. To proceed, run: .rejectall confirm');
    }
    if (typeof sock.groupRequestParticipantsList !== 'function' ||
        typeof sock.groupRequestParticipantsUpdate !== 'function') {
      return reply('❌ This WhatsApp runtime does not support group join-request management.');
    }

    try {
      const pending = await sock.groupRequestParticipantsList(from);
      const jids = [...new Set((Array.isArray(pending) ? pending : [])
        .map(request => request?.jid)
        .filter(jid => typeof jid === 'string' && /^[^@\s]+@[^@\s]+$/.test(jid)))];

      if (!jids.length) return reply('📭 No pending join requests in this group.');

      await sock.groupRequestParticipantsUpdate(from, jids, 'reject');
      try { if (typeof react === 'function') await react('✅'); } catch (_) {}
      return reply(`✅ Successfully rejected *${jids.length}* pending join request(s).`);
    } catch (error) {
      try { if (typeof react === 'function') await react('❌'); } catch (_) {}
      return reply(`❌ Failed to reject pending join requests: ${error?.message || 'WhatsApp request failed.'}`);
    }
  }
};
