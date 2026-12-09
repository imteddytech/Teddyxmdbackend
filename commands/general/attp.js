/**
 * ATTP - Animated Text to Picture Sticker
 */

const { spawn } = require('child_process');
const ffmpegPath = require('../../utils/media/ffmpegPath');
const fs = require('fs');
const path = require('path');
const { writeExifVid } = require('../../utils/media/exif');

const PROJECT_ROOT = path.join(__dirname, '../..');

// Bundled font first (works on any host), then common system paths
const FONT_CANDIDATES = [
  path.join(PROJECT_ROOT, 'assets', 'fonts', 'DejaVuSans-Bold.ttf'),
  path.join(PROJECT_ROOT, 'assets', 'fonts', 'font.ttf'),
  path.join(PROJECT_ROOT, 'assets', 'DejaVuSans-Bold.ttf'),
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/TTF/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
  '/usr/share/fonts/liberation/LiberationSans-Bold.ttf',
  '/usr/share/fonts/truetype/freefont/FreeSansBold.ttf',
  '/usr/share/fonts/noto/NotoSans-Bold.ttf',
  '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
  'C:/Windows/Fonts/arialbd.ttf'
];

function findFont() {
  for (const p of FONT_CANDIDATES) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {}
  }
  return null;
}

module.exports = {
  name: 'attp',
  aliases: ['ttp'],
  category: 'general',
  description: 'Create animated text sticker',
  usage: '<text>',

  async execute(sock, msg, args, extra) {
    try {
      if (args.length === 0) {
        return extra.reply(`❌ Please provide text!\n\nExample: ${extra.prefix || '.'}attp Hello World`);
      }

      const text = args.join(' ');
      if (text.length > 50) {
        return extra.reply('❌ Text is too long! Maximum 50 characters.');
      }

      try {
        const mp4Buffer = await renderBlinkingVideoWithFfmpeg(text);
        const webpBuffer = await writeExifVid(mp4Buffer, { packname: 'TEDDY-XMD-ULTRA' });
        await sock.sendMessage(extra.from, { sticker: webpBuffer }, { quoted: msg });
      } catch (error) {
        console.error('Error generating attp sticker:', error);
        await extra.reply('❌ Failed to generate the sticker.');
      }
    } catch (error) {
      console.error('ATTP command error:', error);
      await extra.reply('❌ An error occurred while creating animated sticker!');
    }
  }
};

function renderBlinkingVideoWithFfmpeg(text) {
  return new Promise((resolve, reject) => {
    const fontPath = findFont();

    if (!fontPath) {
      console.warn('[ATTP] No font file found, falling back to ffmpeg default font (may fail). Add assets/fonts/DejaVuSans-Bold.ttf');
    }

    const escapeDrawtextText = (s) => s
      .replace(/\\/g, '\\\\')
      .replace(/:/g, '\\:')
      .replace(/,/g, '\\,')
      .replace(/'/g, "\\'")
      .replace(/\[/g, '\\[')
      .replace(/\]/g, '\\]')
      .replace(/%/g, '\\%');

    const safeText = escapeDrawtextText(text);

    // Escape font path for the filter (handles Windows drive letters too)
    const safeFontPath = fontPath
      ? fontPath.replace(/\\/g, '/').replace(/:/g, '\\:')
      : null;
    const fontPart = safeFontPath ? `fontfile='${safeFontPath}':` : '';

    // Blink cycle length (seconds) and fast delay ~0.1s per color
    const cycle = 0.3;
    const dur = 1.8; // 6 cycles

    const base = `text='${safeText}':borderw=2:bordercolor=black@0.6:fontsize=56:x=(w-text_w)/2:y=(h-text_h)/2`;

    const drawRed = `drawtext=${fontPart}${base}:fontcolor=red:enable='lt(mod(t\\,${cycle})\\,0.1)'`;
    const drawBlue = `drawtext=${fontPart}${base}:fontcolor=blue:enable='between(mod(t\\,${cycle})\\,0.1\\,0.2)'`;
    const drawGreen = `drawtext=${fontPart}${base}:fontcolor=green:enable='gte(mod(t\\,${cycle})\\,0.2)'`;

    const filter = `${drawRed},${drawBlue},${drawGreen}`;

    const args = [
      '-y',
      '-f', 'lavfi',
      '-i', `color=c=black:s=512x512:d=${dur}:r=20`,
      '-vf', filter,
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart+frag_keyframe+empty_moov',
      '-t', String(dur),
      '-f', 'mp4',
      'pipe:1'
    ];

    const ff = spawn(ffmpegPath(), args);
    const chunks = [];
    const errors = [];
    ff.stdout.on('data', d => chunks.push(d));
    ff.stderr.on('data', e => errors.push(e));
    ff.on('error', reject);
    ff.on('close', code => {
      if (code === 0) return resolve(Buffer.concat(chunks));
      const errText = Buffer.concat(errors).toString();
      reject(new Error(errText.slice(-500) || `ffmpeg exited with code ${code}`));
    });
  });
}
