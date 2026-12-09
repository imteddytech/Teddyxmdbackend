const axios = require('axios');

function parsePair(args) {
  const input = args.join('').trim();
  const parts = input.split('+').map(part => part.trim()).filter(Boolean);
  if (parts.length !== 2) return null;
  const emojiPattern = /^(?:\p{Extended_Pictographic}|\p{Emoji_Presentation}|\p{Emoji}\uFE0F|\u200D|\u20E3)+$/u;
  if (!parts.every(part => emojiPattern.test(part))) return null;
  return parts;
}

module.exports = {
  name: 'emix',
  aliases: ['emojimix', 'emoji-mix'],
  description: 'Mix two emojis',
  usage: '.emix 🥹+😅',
  category: 'general',
  async execute(sock, msg, args = [], extra = {}) {
    const pair = parsePair(args);
    if (!pair) return extra.reply('Use: .emix 🥹+😅');

    try {
      await extra.react?.('🍳');
      const query = encodeURIComponent(`${pair[0]}${pair[1]}`);
      const response = await axios.get(
        `https://levanter.onrender.com/emix?q=${query}`,
        { timeout: 30000 }
      );
      const result = response.data?.result;

      if (!response.data?.status || !result) {
        return extra.reply('No mix found for those emojis.');
      }

      let image;
      if (Buffer.isBuffer(result)) {
        image = result;
      } else if (typeof result === 'string' && result.startsWith('data:image/')) {
        const base64 = result.slice(result.indexOf(',') + 1);
        image = Buffer.from(base64, 'base64');
      } else if (typeof result === 'string' && /^https?:\/\//i.test(result)) {
        const imageResponse = await axios.get(result, {
          responseType: 'arraybuffer',
          timeout: 30000,
        });
        image = Buffer.from(imageResponse.data);
      } else {
        throw new Error('The emoji mix API returned an unsupported image result.');
      }

      await sock.sendMessage(extra.from, {
        image,
        caption: `${pair[0]} + ${pair[1]}`,
      }, { quoted: msg });
      await extra.react?.('✅');
    } catch (error) {
      console.error('[emix]', error.message);
      await extra.reply('Emoji mix is temporarily unavailable.');
    }
  },
};
module.exports.helpers = { parsePair };
