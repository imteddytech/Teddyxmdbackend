'use strict';

module.exports = {
  name: 'promoteall',
  aliases: ['promoteeveryone', 'makealladmin'],
  category: 'admin',
  description: 'Promote all regular members to admin; group owner and bot are protected.',
  usage: '.promoteall confirm',
  groupOnly: true,
  ownerOnly: true,
  botAdminNeeded: true,

  async execute(sock, msg, args, extra) {
    const { from, isGroup, isOwner, isSudo, isBotAdmin, reply, react } = extra;

    if (!isOwner && !isSudo) {
      return reply('❌ Only the bot owner can use this command.');
    }
    if (!isGroup || typeof from !== 'string' || !from.endsWith('@g.us')) {
      return reply('❌ This command only works in groups.');
    }
    if (!isBotAdmin) {
      return reply('❌ The bot must be a group admin to promote members.');
    }
    if (!args.some((arg) => String(arg).toLowerCase() === 'confirm')) {
      return reply('⚠️ This will promote every regular member in the group. Confirm with `.promoteall confirm`.');
    }

    try {
      const metadata = await sock.groupMetadata(from);
      const participants = Array.isArray(metadata?.participants) ? metadata.participants : [];
      if (participants.length === 0) {
        return reply('❌ Could not read the group member list. Try again.');
      }

      const bareId = (jid) => String(jid || '').split('@')[0].split(':')[0];
      const protectedIds = new Set(
        [sock.user?.id, sock.user?.lid, metadata.owner, metadata.creator]
          .filter(Boolean)
          .map(bareId)
      );
      const targets = participants.filter((participant) => {
        if (!participant || participant.admin) return false;
        const candidateIds = [
          participant.id,
          participant.phoneNumber,
          participant.pn,
          participant.userJid,
          participant.lid,
        ].filter((jid) => typeof jid === 'string' && jid);
        if (!candidateIds.length) return false;
        if (candidateIds.some((jid) => protectedIds.has(bareId(jid)))) return false;
        return typeof participant.id === 'string' && participant.id.length > 0;
      });

      const groupName = metadata.subject || 'this group';
      if (targets.length === 0) {
        return reply(`ℹ️ Everybody is already an admin or otherwise protected in *${groupName}*.`);
      }

      const targetJids = targets.map((participant) => participant.id);
      await sock.groupParticipantsUpdate(from, targetJids, 'promote');
      try { await react('✅'); } catch (_) {}

      const names = targets.slice(0, 10)
        .map((participant) => `• @${bareId(participant.id)}`)
        .join('\n');
      const more = targets.length > 10 ? `\n…and ${targets.length - 10} more` : '';
      return reply(
        `👑 *Promoteall done:* promoted ${targets.length} member${targets.length === 1 ? '' : 's'} to admin in *${groupName}*.\n\n${names}${more}`,
        { mentions: targetJids.slice(0, 10) }
      );
    } catch (error) {
      try { await react('❌'); } catch (_) {}
      return reply(`❌ *Promoteall failed:* ${String(error?.message || 'The group update was rejected.').slice(0, 300)}`);
    }
  }
};
