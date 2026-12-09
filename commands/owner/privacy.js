/**
 * Privacy Command
 * Reads and changes the account's privacy settings (junexbaileys >= 1.4.0).
 *
 * Usage:
 *   .privacy                        — show current settings
 *   .privacy last contacts          — who can see last seen
 *   .privacy online match_last_seen
 *   .privacy profile contacts
 *   .privacy status contacts
 *   .privacy readreceipts all|none
 *   .privacy groupadd contacts|contact_blacklist
 *   .privacy mode contacts|closefriends [jid,jid]
 */

const database = require('../../database');

const LABELS = {
  last: '🕐 Last seen',
  online: '🟢 Online',
  profile: '🖼️ Profile photo',
  status: '📸 Status',
  readreceipts: '✅ Read receipts',
  groupadd: '👥 Add to groups',
  call: '📞 Calls',
  messages: '💬 Messages'
};

const CHOICES = {
  last: ['all', 'contacts', 'contact_blacklist', 'none'],
  online: ['all', 'match_last_seen'],
  profile: ['all', 'contacts', 'contact_blacklist', 'none'],
  status: ['all', 'contacts', 'contact_blacklist', 'none'],
  readreceipts: ['all', 'none'],
  groupadd: ['all', 'contacts', 'contact_blacklist'],
  call: ['all', 'known'],
  messages: ['all', 'contacts']
};

const FALLBACK_HINT = 'Update to junexbaileys 1.4.x — `updatePrivacySettings` is required.';

const card = (title, body) => `┏━━『 ${title} 』━━\n\n${body}\n\n┗━━━━━━━━━━━━━━━━`;

module.exports = {
  name: 'privacy',
  aliases: ['privacysettings', 'priv'],
  category: 'owner',
  description: 'View or change WhatsApp privacy settings',
  usage: '.privacy [category] [value]',
  ownerOnly: true,

  async execute(sock, msg, args, extra) {
    try {
      const canRead = typeof sock.fetchPrivacySettings === 'function';
      const canWrite = typeof sock.updatePrivacySettings === 'function';

      // No arguments (or "show") — print the current settings.
      if (!args.length || args[0].toLowerCase() === 'show') {
        if (!canRead) return extra.reply(`❌ *Not available.*\n\n➥ ${FALLBACK_HINT}`);

        const settings = await sock.fetchPrivacySettings(true);
        const lines = Object.entries(settings || {})
          .filter(([key]) => LABELS[key])
          .map(([key, value]) => `➥ ${LABELS[key]} ➜ \`${value}\``)
          .join('\n');

        return extra.reply(
          card(
            '🔒 PRIVACY',
            (lines || '➥ No settings returned') +
              `\n\n_Change one:_ \`${extra.prefix || '.'}privacy last contacts\`` +
              `\n_Status audience:_ \`${extra.prefix || '.'}privacy mode contacts\``
          )
        );
      }

      const key = args[0].toLowerCase();

      // Status audience lives in an app-state patch, not the privacy IQ.
      if (key === 'mode' || key === 'statusmode') {
        if (typeof sock.updateStatusDistributionMode !== 'function') {
          return extra.reply(`❌ *Not available.*\n\n➥ ${FALLBACK_HINT}`);
        }

        const wanted = (args[1] || '').toLowerCase();
        const mode = wanted === 'closefriends' || wanted === 'close' ? 3 : wanted === 'contacts' ? 2 : null;
        if (mode === null) {
          return extra.reply(
            card('🔒 STATUS AUDIENCE', `➥ Choose ➜ \`contacts\` or \`closefriends\`\n\n_Example:_ \`${extra.prefix || '.'}privacy mode closefriends\``)
          );
        }

        const jids = (args[2] || '')
          .split(',')
          .map(j => j.trim())
          .filter(Boolean);

        await sock.updateStatusDistributionMode(mode, jids.length ? jids : undefined);

        return extra.reply(
          card(
            '🔒 STATUS AUDIENCE',
            `➥ Now ➜ ${mode === 3 ? 'close friends only' : 'all contacts'}` + (jids.length ? `\n➥ Extra ➜ ${jids.length} contact(s)` : '')
          )
        );
      }

      if (!LABELS[key]) {
        const list = Object.keys(LABELS)
          .map(k => `• \`${extra.prefix || '.'}privacy ${k} <value>\``)
          .join('\n');
        const values = Object.entries(CHOICES)
          .map(([k, v]) => `➥ ${k} ➜ ${v.join(' | ')}`)
          .join('\n');

        return extra.reply(card('🔒 PRIVACY', `${list}\n\n${values}`));
      }

      const value = (args[1] || '').toLowerCase();
      const allowed = CHOICES[key] || [];

      if (!value) {
        return extra.reply(
          card(
            `🔒 ${LABELS[key].toUpperCase()}`,
            `➥ Options ➜ ${allowed.map(v => `\`${v}\``).join(' · ')}\n\n_Example:_ \`${extra.prefix || '.'}privacy ${key} ${allowed[0]}\``
          )
        );
      }

      if (!allowed.includes(value)) {
        return extra.reply(`❌ *${LABELS[key]}* only accepts: ${allowed.map(v => `\`${v}\``).join(', ')}`);
      }

      if (!canWrite) return extra.reply(`❌ *Not available.*\n\n➥ ${FALLBACK_HINT}`);

      await sock.updatePrivacySettings({ [key]: value });

      return extra.reply(card('🔒 PRIVACY UPDATED', `➥ ${LABELS[key]} ➜ \`${value}\`\n\n_Check it in the phone app to confirm._`));
    } catch (error) {
      console.error('[privacy] error:', error);
      return extra.reply(`❌ *Privacy error*\n\n➥ Reason ➜ ${error.message}\n\n┗━━━━━━━━━━━━━━━━`);
    }
  }
};
