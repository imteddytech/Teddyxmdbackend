/**
 * Report Command
 * Reports a message, a chat, a group, a channel or a status to WhatsApp.
 * Uses the library's native spam-report IQs (junexbaileys >= 1.2.0).
 *
 * Usage:
 *   .report                 — report the chat you are in (reply anything)
 *   .report spam            — report the quoted message for spam
 *   .report scam            — quoted message, scam/fraud reason
 *   .report channel         — report the quoted channel post
 *   .report status          — report the quoted status
 */

const { resolveQuoted } = require('../../utils/media/quotedMedia');
const database = require('../../database');

const REASONS = {
  spam: 3,
  scam: 6,
  fraud: 6,
  offensive: 4,
  insult: 4,
  otp: 5,
  nointerest: 1,
  nosignup: 2
};

const FALLBACK_HINT =
  'Update the WhatsApp library to junexbaileys 1.4.x — reporting needs `sock.reportSpam`.';

module.exports = {
  name: 'report',
  aliases: ['spamreport', 'reportchat'],
  category: 'general',
  description: 'Report a message, chat, group, channel or status to WhatsApp',
  usage: '.report [spam|scam|offensive|otp|nointerest]',

  async execute(sock, msg, args, extra) {
    try {
      if (typeof sock.reportSpam !== 'function') {
        return extra.reply(`❌ *Reporting is not available.*\n\n➥ ${FALLBACK_HINT}`);
      }

      const reasonWord = (args[0] || '').toLowerCase();
      const reason = REASONS[reasonWord];
      const quoted = resolveQuoted(msg);

      if (typeof extra.react === 'function') await extra.react('🚩');

      let result;
      let what;

      if (quoted) {
        // Report the message the caller replied to.
        const target = { ...quoted.fullQuoted, messageTimestamp: Math.floor(Date.now() / 1000) };
        const chatId = target.key.remoteJid || extra.from;
        const reporterOptions = reason ? { reason } : {};

        if (chatId === 'status@broadcast' && typeof sock.reportStatus === 'function') {
          result = await sock.reportStatus(chatId, [target], reporterOptions);
          what = 'status';
        } else if (chatId.endsWith('@newsletter') && typeof sock.reportChannelStatus === 'function') {
          result = await sock.reportChannelStatus(chatId, [target], reporterOptions);
          what = 'channel post';
        } else {
          result = await sock.reportSpam([target], reporterOptions);
          what = 'message';
        }
      } else if (extra.isGroup && typeof sock.reportGroup === 'function') {
        const subject = extra.groupMetadata?.subject || '';
        result = await sock.reportGroup(extra.from, [], {
          groupSubject: subject,
          ...(reason ? { reason } : {})
        });
        what = 'group';
      } else if (typeof sock.reportContact === 'function') {
        result = await sock.reportContact(extra.from, [], reason ? { reason } : {});
        what = 'chat';
      } else {
        return extra.reply(
          `🚩 *Nothing to report*\n\n➥ Reply to the message you want to report, or run this inside the chat.\n\n┗━━━━━━━━━━━━━━━━`
        );
      }

      const ids = Array.isArray(result)
        ? result.map(r => r?.reportId).filter(Boolean)
        : [result?.reportId].filter(Boolean);

      return extra.reply(
        `┏━━『 🚩 REPORTED 』━━\n\n` +
          `➥ Target   ➜ ${what}\n` +
          `➥ Reason   ➜ ${reasonWord || 'default'}\n` +
          `➥ Report ID ➜ ${ids.length ? ids.join(', ') : 'accepted (no id returned)'}\n\n` +
          `_WhatsApp reviews reports. Abusing this can get the bot restricted._\n\n` +
          `┗━━━━━━━━━━━━━━━━`
      );
    } catch (error) {
      console.error('[report] error:', error);
      const message =
        error?.output?.statusCode === 429
          ? 'WhatsApp is rate-limiting reports right now. Try again later.'
          : error.message;
      return extra.reply(`❌ *Report failed*\n\n➥ Reason ➜ ${message}\n\n┗━━━━━━━━━━━━━━━━`);
    }
  }
};
