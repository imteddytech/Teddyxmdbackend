/**
 * TEDDY X SHORT command - create a short URL with Teddy Tech's shortener.
 * Keeps compatibility with the public POST /api/shorten endpoint.
 */
const axios = require('axios');
const SHORTENER_API = 'https://short.teddytech.store/api/shorten';
module.exports = {
  name: 'short',
  aliases: ['shorturl', 'tinyurl'],
  category: 'tools',
  description: 'Shorten a URL using TEDDY X SHORT',
  usage: '.short <url> [custom-alias]',
  async execute(sock, msg, args, extra) {
    const input = args.join(' ').trim();
    const match = input.match(/^(https?:\/\/\S+)(?:\s+([A-Za-z0-9_-]{3,32}))?$/i);
    if (!match) return extra.reply('❌ Provide a valid URL.\nExample: .short https://example.com/very/long/link\nCustom alias: .short https://example.com teddy');
    try {
      await sock.sendMessage(extra.from, { react: { text: '⏳', key: msg.key } });
      const { data } = await axios.post(SHORTENER_API, { url: match[1], customAlias: match[2] || '' }, { timeout: 20000 });
      if (!data?.shortUrl) throw new Error(data?.error || 'Shortener returned no link');
      await sock.sendMessage(extra.from, { react: { text: '✅', key: msg.key } });
      return extra.reply(`🔗 *TEDDY X SHORT*\n\n*Short URL:* ${data.shortUrl}\n*Original:* ${match[1]}\n\n_Your link is ready to share._`);
    } catch (e) {
      console.error('[TEDDY X SHORT]', e.message);
      await sock.sendMessage(extra.from, { react: { text: '❌', key: msg.key } });
      return extra.reply(`❌ Could not shorten that URL: ${e.response?.data?.error || e.message}`);
    }
  }
};
