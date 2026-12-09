/**
 * GetSession Command - Owner only
 * Shows the Session ID status. Raw session export was RETIRED — the
 * TEDDY-XMD~ Session ID (from the pairing page) is the single official
 * session mechanism.
 */

const crypto = require('crypto');
const teddyAuth = require('../../utils/store/teddyAuth');

module.exports = {
  name: 'getsession',
  aliases: ['sessionid', 'mysession', 'session'],
  category: 'owner',
  description: 'Show your Session ID status',
  usage: '.getsession',
  ownerOnly: true,
  adminOnly: false,
  groupOnly: false,
  botAdminOnly: false,

  async execute(sock, msg, args, extra) {
    try {
      // The Session ID already lives in the bot's environment; never print
      // the raw value. Show a masked form plus a server reachability check.
      const sessionId = String(process.env.SESSION_ID || '').trim();
      if (sessionId) {
        const redacted = sessionId.slice(0, 8) + '…' + sessionId.slice(-4);
        const fingerprint = crypto.createHash('sha256').update(sessionId).digest('hex').slice(0, 8);
        
        let serverLine = '';
        try {
          const res = await fetch(`${teddyAuth.SERVER_URL}/health`, {
            signal: AbortSignal.timeout(5000),
          });
          serverLine = res.ok ? '\n📡 Server: reachable' : `\n📡 Server: HTTP ${res.status}`;
        } catch (error) {
          serverLine = `\n📡 Could not reach the session server: ${error.message}`;
        }

        return extra.reply(
          `╭━━『 *Session ID (active)* 』━━╮\n\n` +
          `🔑 Session ID: \`${redacted}\`\n` +
          `🔖 Fingerprint: \`${fingerprint}\`\n` +
          `🔗 Server: ${teddyAuth.SERVER_URL}\n` +
          `📡 Status: configured` +
          `${serverLine}\n\n` +
          `📋 The full Session ID is in your bot's environment\n` +
          `(SESSION_ID).\n\n` +
          `⚠️ Lost it or suspect a leak? Re-pair at\n` +
          `${teddyAuth.SERVER_URL}/pair and set the fresh Session ID.\n` +
          `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━╯`
        );
      }

      // ── No Session ID configured ─────────────────────────────────────────
      return extra.reply(
        '❌ *No Session ID configured.*\n\n' +
        `1️⃣ Pair at ${teddyAuth.SERVER_URL}/pair\n` +
        '2️⃣ Copy your TEDDY-XMD~ (or supported alias) Session ID\n' +
        "3️⃣ Set it as SESSION_ID in this bot's .env\n" +
        '4️⃣ Restart the bot'
      );
    } catch (error) {
      console.log('GetSession command error:', error.message);
      await extra.reply(`❌ Failed to read session status: ${error.message}`);
    }
  }
};
