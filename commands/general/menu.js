const { loadCommands } = require('../../utils/commands/commandLoader');
const { generateWAMessageFromContent } = require('@whiskeysockets/baileys');
const { sendButtons } = require('../../utils/teddyButtons');
const { applyFont } = require('../../utils/text/fontConverter');
const fs = require('fs');
const path = require('path');
const os = require('os');
const axios = require('axios');
const db = require('../../database');

const MENU_SETTINGS_FILE = path.join(__dirname, '../../data/menuSettings.json');

const detectPlatform = () => {
  if (process.env['TEDDY-X-HOSTHOSTING']) return '🐻 TXH'; // deployed via Teddy-X-Host (checked before DYNO, since TXH runs on Heroku)
  if (process.env.JHP_PLATFORM) return "🚴 𝗝.𝗛.𝗣";
  if (process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID) return "🚉 Railway";
  if (process.env.DYNO) return "☁️ Heroku";
  if (process.env.RENDER) return "⚡ Render";
  if (process.env.REPL_ID || process.env.REPL_SLUG) return "🔵 Replit";
  if (process.env.PREFIX && process.env.PREFIX.includes("termux")) return "📱 Termux";
  if (process.env.PORTS && process.env.CYPHERX_HOST_ID) return "🌀 CypherX Platform";
  if (process.env.P_SERVER_UUID) return "🖥️ Panel";
  if (process.env.LXC) return "📦 Linux Container (LXC)";
  switch (os.platform()) {
    case "win32": return "🪟 Windows";
    case "darwin": return "🍎 macOS";
    case "linux": return "🐧 Linux";
    default: return "❓ Unknown";
  }
};

function getMenuStyle() {
  // SQLite is the source of truth — .setmenu writes there via database.js.
  // The runtime store and data/menuSettings.json are legacy fallbacks kept
  // so existing deployments do not lose their style on upgrade.
  try {
    const db = require('../../database');
    const stored = db.getMenuSettings ? db.getMenuSettings() : null;
    if (stored && stored.menuStyle) return String(stored.menuStyle);
  } catch { /* fall through to the legacy sources below */ }

  try {
    const runtimeSettings = require('../../utils/settings');
    const fromStore = runtimeSettings.get('menuStyle');
    if (fromStore && fromStore !== '1') return fromStore;
    if (!fs.existsSync(MENU_SETTINGS_FILE)) return fromStore || '3';
    return JSON.parse(fs.readFileSync(MENU_SETTINGS_FILE, 'utf8')).menuStyle || fromStore || '3';
  } catch {
    return '3';
  }
}

function formatUptime() {
  const s = Math.floor(process.uptime());
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  parts.push(`${sec}s`);
  return parts.join(' ');
}

function formatMemory(bytes) {
  if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(2) + ' GB';
  if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
  return (bytes / 1024).toFixed(0) + ' KB';
}

const progressBar = (used, total, size = 10) => {
  const percentage = Math.round((used / total) * size);
  const bar = '█'.repeat(percentage) + '░'.repeat(size - percentage);
  return `[${bar}] ${Math.round((used / total) * 100)}%`;
};

const CATEGORY_ORDER = [
  'general', 'ai', 'admin', 'owner', 'media',
  'sports', 'fun', 'utility', 'anime', 'textmaker',
];

const CATEGORY_LABELS = {
  general:   'GEN-CMD',
  ai:        'AI-CMD',
  admin:     'ADM-CMD',
  owner:     'OWN-CMD',
  media:     'MEDIA-CMD',
  sports:    'SPORT-CMD',
  fun:       'FUN-CMD',
  utility:   'UTIL-CMD',
  anime:     'ANIME-CMD',
  textmaker: 'MAKER-CMD',
};

function buildMenuText(categories, extra, totalCount, speed, msg) {
  const prefix = db.getBotSetting('prefix') || '.';
  const bot = 'TEDDY-XMD-ULTRA';
  const ownerName = (Array.isArray(db.getOwnerNames()) ? db.getOwnerNames()[0] : db.getOwnerNames()) || 'Teddy';
  const hostName = detectPlatform();
  const uptimeFormatted = formatUptime();
  const { getModeLabel } = require('../../utils/botMode');
  const currentMode = getModeLabel();
  const totalMemory = os.totalmem();
  const botUsedMemory = process.memoryUsage().rss;
  const systemUsedMemory = totalMemory - os.freemem();
  const readmore = String.fromCharCode(8206).repeat(4001);
  const ping = Number.isInteger(speed) ? `${speed}` : speed.toFixed(2);
  const pushname = msg?.pushName || extra?.pushName || extra?.pushname || 'User';
  const sender = extra?.sender || msg?.key?.participant || msg?.key?.remoteJid || '';
  const senderTag = sender ? `@${String(sender).split('@')[0]}` : pushname;
  const now = new Date();
  const hour = now.getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const currentDateTime = now.toLocaleString('en-KE', { timeZone: 'Africa/Nairobi', dateStyle: 'medium', timeStyle: 'short' });
  const moodEmoji = hour < 12 ? '🌅' : hour < 18 ? '☀️' : '🌙';

  let show = { showUptime: true, showMemory: true, showProgressBar: true, showPluginCount: true };
  try { if (db.getMenuSettings) show = { ...show, ...db.getMenuSettings() }; } catch {}

  let menu = `╭━━━『 🐻 *TEDDY-XMD-ULTRA* 』━━━╮\n`;
  menu += `│  👋 Welcome, *${pushname}*\n`;
  menu += `│  🤖 Version: *v${db.VERSION}*\n`;
  menu += `│  👑 Owner: *${ownerName}*  •  Developer: *Teddy*\n`;
  menu += `│  ⚙️ Mode: *${currentMode}*  •  Prefix: *${prefix}*\n`;
  menu += `│  🖥️ ${hostName}  •  ⚡ ${ping} ms\n`;
  if (show.showUptime) menu += `│  ⏱️ Uptime: ${uptimeFormatted}\n`;
  if (show.showMemory) menu += `│  🧠 RAM: ${formatMemory(botUsedMemory)} / ${formatMemory(totalMemory)}\n`;
  if (show.showPluginCount) menu += `│  🧩 Commands: ${totalCount}\n`;
  menu += `│  ${greeting}, ${senderTag} ${moodEmoji}\n`;
  menu += `│  🕒 ${currentDateTime}\n`;
  menu += `╰━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n`;
  menu += `⚡ *SMARTER • FASTER • MORE POWERFUL*\n`;
  menu += `👑 *Powered by Teddy Tech*\n\n${readmore}\n`;

  const allCategoryKeys = Object.keys(categories).filter(k => categories[k]?.length > 0);
  const ordered = [...CATEGORY_ORDER.filter(k => allCategoryKeys.includes(k)), ...allCategoryKeys.filter(k => !CATEGORY_ORDER.includes(k)).sort()];
  let sectionIndex = 0;
  for (const key of ordered) {
    const cmds = categories[key];
    if (!cmds?.length) continue;
    const label = key.replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
    menu += `╭───『 ✦ ${label.toUpperCase()} ✦ 』───╮\n`;
    for (const cmd of cmds) menu += `│  ▸ ${prefix}${cmd.name}\n`;
    menu += `╰────────────────────────╯\n\n`;
    sectionIndex++;
    if (sectionIndex % 3 === 0) menu += `${readmore}\n`;
  }
  return menu;
}

let defaultThumbnailCache = null;
async function getThumbnail() {
  // A user-selected image always takes priority over the branded default.
  try {
    const menuImage = db.getMenuImageSettings ? db.getMenuImageSettings() : null;
    if (menuImage && menuImage.custom && menuImage.imageData) {
      let b64 = String(menuImage.imageData).trim();
      if (b64.startsWith('data:')) b64 = b64.slice(b64.indexOf(',') + 1);
      const buf = Buffer.from(b64, 'base64');
      if (buf.length) return buf;
    }
  } catch (_) {}

  const customPath = path.join(__dirname, '../../data/custom_menu.jpg');
  if (fs.existsSync(customPath)) {
    try { return fs.readFileSync(customPath); } catch (_) {}
  }

  // One consistent default image for menu and repository previews.
  if (defaultThumbnailCache) return defaultThumbnailCache;
  try {
    const response = await axios.get('https://u.pone.rs/dqsdgrua.jpeg', {
      responseType: 'arraybuffer', timeout: 20000,
      headers: { 'User-Agent': 'TEDDY-XMD-ULTRA' },
    });
    const image = Buffer.from(response.data);
    if (image.length) defaultThumbnailCache = image;
  } catch (error) {
    console.error('[Menu] Default Teddy image download failed:', error.message);
  }
  return defaultThumbnailCache;
}

module.exports = {
  name: 'menu',
  aliases: ['menulist', 'fullmenu'],
  category: 'general',
  description: 'Show all available commands',
  usage: '.menu',

  async execute(sock, msg, args, extra) {
    try {
      const commands = loadCommands();
      const categories = {};
      let uniqueCount = 0;

      commands.forEach((cmd, name) => {
        if (cmd.name === name) {
          if (!categories[cmd.category]) categories[cmd.category] = [];
          categories[cmd.category].push(cmd);
          uniqueCount++;
        }
      });

      const menustyle = getMenuStyle();

      // ── Loading message ─────────────────────────────────────────────────
      const loadingMsg = await sock.sendMessage(extra.from, {
        text: applyFont('⏳ Loading....')
      }, { quoted: msg });

      const markDone = () => sock.sendMessage(extra.from, {
        text: applyFont(`_${db.getBotSetting('botName')}..._`),
        edit: loadingMsg.key
      }).catch(() => {});

      const msgTimestamp = msg.messageTimestamp
        ? msg.messageTimestamp * 1000
        : Date.now();
      const speedMs = Date.now() - msgTimestamp;

      const menulist = buildMenuText(categories, extra, uniqueCount, speedMs, msg);
      const tylorkids = await getThumbnail();
      const botname = 'TEDDY-XMD-ULTRA';
      const ownername = (Array.isArray(db.getOwnerNames()) ? db.getOwnerNames()[0] : db.getOwnerNames()) || 'Bot Owner';
      const social = db.getSocialLinks ? db.getSocialLinks() : db.SOCIAL;
      const plink = social?.github || 'https://github.com';
      const chatId = extra.from;
      const socialFooter = `\n\n🔗 *GitHub:* ${plink}\n📸 *Instagram:* ${social?.instagram || 'https://instagram.com'}`;
      const fullMenu = applyFont(menulist + socialFooter + `\n> ${db.getBotSetting('botName')}`);
      // Styles 2 & 3: menu body only, the "Powered by" footer is the sole footer
      const plainMenu = applyFont(menulist);
      const teddyFooter = 'Powered by Teddy';

      if (menustyle === '1') {
        // ── Document carrying the menu, logo as the document thumbnail ──
        // The ad-reply card is gone here for the same reason as style 3: it is
        // WhatsApp's advertising construct, and document + externalAdReply is
        // accepted by the server and then never rendered for the recipient.
        // A real `jpegThumbnail` on the document gives the same logo preview.
        // `fileLength` is gone too: it declared ~9.9 MB for a PNG of a few KB,
        // which is why the download broke for anyone who tapped it.
        await sock.sendMessage(chatId, {
          document: { url: "https://i.ibb.co/2W0H9Jq/avatar-contact.png" },
          caption: fullMenu,
          mimetype: "application/zip",
          fileName: `${botname}.zip`,
          ...(Buffer.isBuffer(tylorkids) ? { jpegThumbnail: tylorkids } : {}),
          contextInfo: { mentionedJid: [extra.sender] },
        }, { quoted: msg });
        await markDone();

      } else if (menustyle === '2') {
        // ── Text only + cta_url (Open Repo) button, "Powered by" footer only ──
        const repoUrl = social?.github || 'https://github.com';
        try {
          await sendButtons(sock, chatId, {
            text: plainMenu,
            footer: teddyFooter,
            mentions: [extra.sender],
            buttons: [
              {
                name: 'cta_url',
                buttonParamsJson: JSON.stringify({
                  display_text: '🐻 TEDDY SOURCE CODE',
                  url: repoUrl,
                }),
              },
            ],
          }, { quoted: msg });
        } catch {
          // Fallback: plain text if buttons fail
          await sock.sendMessage(chatId, {
            text: plainMenu,
            footer: teddyFooter,
            mentions: [extra.sender],
          }, { quoted: msg });
        }
        await markDone();

      } else if (menustyle === '3') {
        // ── Text + image header + cta_url (Open Repo) + ping button, "Powered by" footer only ──
        const prefix  = db.getBotSetting('prefix') || '.';
        const repoUrl = social?.github || 'https://github.com';

        // The ad-reply card is deliberately absent from this payload: WhatsApp
        // classifies an externalAdReply as an advertisement, and once the message
        // is interactive too it is rendered as the "secure service from Meta"
        // notice instead of the menu. Confirmed by A/B test — with the card the
        // menu never arrived outside the owner DM, without it it lands everywhere.
        // Do not "restore" it here. A plain link in the text gives the same
        // preview effect without the business classification.
        await sendButtons(sock, chatId, {
          image: tylorkids ? { buffer: tylorkids, mimetype: 'image/jpeg' } : undefined,
          text: plainMenu,
          footer: teddyFooter,
          mentions: [extra.sender],
          buttons: [
            {
              name: 'cta_url',
              buttonParamsJson: JSON.stringify({
                display_text: '🐻 TEDDY SOURCE CODE',
                url: repoUrl,
              }),
            },
            {
              id:   `${prefix}ping`,
              text: '⚡ SYSTEM PING',
            },
            {
              id:   `${prefix}menu`,
              text: '⌘ COMMAND PANEL',
            },
          ],
        }, { quoted: msg });
        await markDone();

      } else if (menustyle === '4') {
        await sock.sendMessage(chatId, {
          image: tylorkids || { url: "https://i.ibb.co/2W0H9Jq/avatar-contact.png" },
          caption: fullMenu,
          mentions: [extra.sender],
        }, { quoted: msg });
        await markDone();

      } else if (menustyle === '5') {
        try {
          // relayMessage ignores `quoted`, and generateWAMessageFromContent does
          // not reliably inject it through the viewOnceMessage wrapper, so the
          // quote is built explicitly inside interactiveMessage.contextInfo.
          const quotedContext = {
            stanzaId: msg.key.id,
            participant: msg.key.participant || msg.key.remoteJid,
            remoteJid: msg.key.remoteJid,
            quotedMessage: msg.message,
            mentionedJid: [extra.sender],
          };

          const massage = generateWAMessageFromContent(chatId, {
            viewOnceMessage: {
              message: {
                interactiveMessage: {
                  body: { text: null },
                  footer: { text: fullMenu },
                  nativeFlowMessage: { buttons: [{ text: null }] },
                  contextInfo: quotedContext,
                },
              },
            },
          }, { quoted: msg, userJid: sock.user?.id });

          await sock.relayMessage(chatId, massage.message, { messageId: massage.key.id });
          await markDone();
        } catch {
          await sock.sendMessage(chatId, { text: fullMenu, mentions: [extra.sender] }, { quoted: msg });
          await markDone();
        }

      } else if (menustyle === '6') {
        // ── "Payment request" framing, sent as a native-flow interactive ──
        // requestPaymentMessage is a business-account construct: a personal
        // number gets "Payment message · Amount unavailable", and the note that
        // carries the menu is dropped for the recipient — the menu never lands.
        // The header keeps the payment look while going through the path that
        // actually renders everywhere (the same one style 3 now uses).
        const prefix6  = db.getBotSetting('prefix') || '.';
        const repoUrl6 = social?.github || 'https://github.com';
        try {
          await sendButtons(sock, chatId, {
            title: '💳 𝗣𝗔𝗬𝗠𝗘𝗡𝗧 𝗥𝗘𝗤𝗨𝗘𝗦𝗧',
            text: fullMenu,
            footer: teddyFooter,
            mentions: [extra.sender],
            buttons: [
              {
                name: 'cta_url',
                buttonParamsJson: JSON.stringify({
                  display_text: '🐻 TEDDY SOURCE CODE',
                  url: repoUrl6,
                }),
              },
              {
                id:   `${prefix6}ping`,
                text: '⚡ SYSTEM PING',
              },
            ],
          }, { quoted: msg });
          await markDone();
        } catch {
          await sock.sendMessage(chatId, { text: fullMenu, mentions: [extra.sender] }, { quoted: msg });
          await markDone();
        }

      } else {
        await sock.sendMessage(chatId, {
          text: fullMenu,
          mentions: [extra.sender],
        }, { quoted: msg });
        await markDone();
      }

    } catch (error) {
      console.error('Menu error:', error);
      await extra.reply(`❌ Error: ${error.message}`);
    }
  }
};
