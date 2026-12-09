const axios = require('axios');
const database = require('../../database');

module.exports = {
  name: 'lyrics',
  aliases: ['lyric', 'lirik'],
  category: 'media',
  description: 'Get lyrics of a song',
  usage: '<song name>',

  async execute(sock, msg, args) {
    const jid = msg.key.remoteJid;

    if (args.length === 0) {
      return await sock.sendMessage(jid, {
        text: `❌ Please provide a song name!\n\nExample: ${database.getBotSetting('prefix')}lyrics Despacito`
      });
    }

    const query = args.join(' ');

    try {
      const res = await axios.get(
        `https://api.nexray.eu.cc/search/lyrics?q=${encodeURIComponent(query)}`,
        { timeout: 15000 }
      );

      const r = res.data?.result;
      const l = r?.lyrics;

      let lyrics = typeof l === 'string' ? l : (l?.plain_lyrics || '');
      if (!res.data?.status || !r || !lyrics || lyrics === '-') {
        return await sock.sendMessage(jid, {
          text: '❌ Could not find lyrics for that song. Try a different song name or spelling.'
        });
      }

      lyrics = lyrics.trim();
      if (lyrics.length > 4000) {
        lyrics = lyrics.substring(0, 4000) + '...\n\n_Lyrics truncated — showing first part only_';
      }

      const title  = r.title  || l?.track_name  || l?.name || 'Unknown Title';
      const artist = r.artist || l?.artist_name || 'Unknown Artist';
      const album  = l?.album_name;

      const caption =
        `🎵 *${title}*\n` +
        `👤 *Artist:* ${artist}\n` +
        (album ? `💿 *Album:* ${album}\n` : '') +
        `\n📝 *Lyrics:*\n${lyrics}\n\n` +
        `_Fetched by ${database.getBotSetting('botName')}_`;

      if (r.thumbnail) {
        await sock.sendMessage(jid, {
          image: { url: r.thumbnail },
          caption
        }, { quoted: msg });
      } else {
        await sock.sendMessage(jid, { text: caption }, { quoted: msg });
      }

    } catch (error) {
      console.error('Lyrics command error:', error);
      await sock.sendMessage(jid, {
        text: '❌ An error occurred while fetching lyrics!'
      });
    }
  }
};
