module.exports = {
  name: 'restart',
  aliases: ['reboot'],
  category: 'owner',
  description: 'Restart the bot.',
  ownerOnly: true,

  async execute(sock, msg, args, extra) {
    const from = extra?.from || msg.key.remoteJid;

    const sent = await sock.sendMessage(from, { text: '🔄 Restarting...' }, { quoted: msg });

    // Flush the database BEFORE the process dies.
    //
    // Database backups are debounced 15s, but this command kills the process
    // after 2.5s, so a setting changed just before .restart was only in the
    // live SQLite file and not yet in the .backup. If the host then loses the
    // live file, boot restores the stale backup and quietly reverts the
    // setting. Reported 2026-12-03: anti-delete and anti-edit came back OFF
    // after .restart.
    try {
        const db = require('../../database.js');
        await db.ready;
        await db.flushBackup?.();
    } catch (_) {
        // A failed flush must never block the restart.
    }

    await new Promise(r => setTimeout(r, 1500));
    await sock.sendMessage(from, { text: `✅ Restarting now`, edit: sent.key });

    setTimeout(() => process.exit(1), 1000);
  }
};
