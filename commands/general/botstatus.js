const os = require('os');
const database = require('../../database');
let sendButtons;
try { ({ sendButtons } = require('../../utils/teddyButtons')); } catch (_) { sendButtons = null; }
const { applyFont }    = require('../../utils/text/fontConverter');

// ── Helpers ───────────────────────────────────────────────────────────────────

function formatUptime(ms) {
    const s   = Math.floor(ms / 1000);
    const d   = Math.floor(s / 86400);
    const h   = Math.floor((s % 86400) / 3600);
    const m   = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const parts = [];
    if (d) parts.push(`${d}d`);
    if (h) parts.push(`${h}h`);
    if (m) parts.push(`${m}m`);
    parts.push(`${sec}s`);
    return parts.join(' ');
}

function detectPlatform() {
  if (process.env['TEDDY-X-HOSTHOSTING']) return '🐻 TXH'; // deployed via Teddy-X-Host (checked before DYNO, since TXH runs on Heroku)
    if (process.env.HEROKU)                               return '☁️ Heroku';
    if (process.env.RAILWAY_STATIC_URL)                   return '🚉 Railway';
    if (process.env.RENDER)                               return '⚡ Render';
    if (process.env.REPLIT_DB_URL || process.env.REPL_ID) return '🔵 Replit';
    if (process.env.P_SERVER_UUID)                        return '🖥️ Pterodactyl';
    const p = os.platform();
    if (p === 'linux')  return '🐧 Linux VPS';
    if (p === 'win32')  return '🪟 Windows';
    if (p === 'darwin') return '🍎 macOS';
    return p;
}

function extractButtonResponseId(msg) {
    return (
        msg.message?.buttonsResponseMessage?.selectedButtonId ||
        msg.message?.templateButtonReplyMessage?.selectedId ||
        msg.message?.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson ||
        null
    );
}

function getResponseSender(msg) {
    return msg.key?.participant || msg.key?.remoteJid;
}

// ── Module ────────────────────────────────────────────────────────────────────

module.exports = {
    name: 'botstatus',
    aliases: ['status', 'run'],
    category: 'general',
    description: 'View bot status, uptime, and system info',
    usage: '.botstatus',

    async execute(sock, msg, args, extra) {
        try {
            const chatId         = extra.from;
            const prefix         = database.getBotSetting('prefix') === '' ? 'none' : (database.getBotSetting('prefix') || '.');
            const originalSender = msg.key?.participant || msg.key?.remoteJid;
            const dateNow        = Date.now();

            // ── Gather stats ──────────────────────────────────────────────────
            const uptime     = formatUptime(process.uptime() * 1000);
            const totalMem   = (os.totalmem() / 1024 / 1024).toFixed(0);
            const usedMem    = ((os.totalmem() - os.freemem()) / 1024 / 1024).toFixed(0);
            const memPercent = ((1 - os.freemem() / os.totalmem()) * 100).toFixed(1);
            const cpus       = os.cpus();
            const cpuModel   = cpus[0]?.model?.trim() || 'Unknown';
            const cpuCount   = cpus.length;
            const platform   = detectPlatform();
            const nodeVer    = process.version;
            const ownerName  = (Array.isArray(database.getOwnerNames()) ? database.getOwnerNames()[0] : database.getOwnerNames()) || 'Bot Owner';
            const cmdCount   = extra.getCommandCount ? extra.getCommandCount() : 'N/A';
            const speedMs    = Date.now() - (msg.messageTimestamp * 1000);
            const autoDownloadStatus = database.getAutoDownloadStatusSettings();
            const { getModeLabel } = require('../../utils/botMode');

            const text = applyFont(
                `┏━━『 BOT STATUS 』━━\n\n` +

                `➥ Bot Name  ➜ ${database.getBotSetting('botName')}\n` +
                `➥ Prefix    ➜ [ ${prefix} ]\n` +
                `➥ Owner     ➜ ${ownerName}\n` +
                `➥ Commands  ➜ ${cmdCount}\n` +
                `➥ Uptime    ➜ ${uptime}\n` +
                `➥ Speed     ➜ ${speedMs}ms\n\n` +

                `┃ System\n` +

                `➥ Platform  ➜ ${platform}\n` +
                `➥ Node.js   ➜ ${nodeVer}\n` +
                `➥ RAM       ➜ ${usedMem}/${totalMem} MB (${memPercent}%)\n` +
                `➥ CPU       ➜ ${cpuModel}\n` +
                `➥ Cores     ➜ ${cpuCount}\n` +
                `➥ Timezone  ➜ ${database.getTimeZone()}\n\n` +

                `┃ Behavior\n` +

                `➥ Mode          ➜ ${getModeLabel()}\n` +
                `➥ Auto Read     ➜ ${({ all: '✅', contacts: '👥', pm: '📩', gc: '💬' })[database.getBotSetting('autoReadMode') || 'off'] || '❌'} (${(database.getBotSetting('autoReadMode') || 'off').toUpperCase()})\n` +
                `➥ Auto Typing   ➜ ${database.getBotSetting('autoTyping')    ? '✅' : '❌'}\n` +
                `➥ Auto React    ➜ ${database.getBotSetting('autoReact')     ? '✅' : '❌'} (${database.getBotSetting('autoReactMode') || 'bot'})\n` +
                `➥ Auto Sticker  ➜ ${database.getBotSetting('autoSticker')   ? '✅' : '❌'}\n` +
                `➥ Auto Download ➜ ${autoDownloadStatus.enabled ? `✅ (${autoDownloadStatus.mode})` : '❌'}\n\n` +

                `┗━━━━━━━━━━━━━━━━`
            );

            const footer = `> Powered by ${database.getBotSetting('botName')}`;
            if (sendButtons) {
                await sendButtons(sock, chatId, {
                    title:  '',
                    text,
                    footer,
                    buttons: [
                        { id: `${prefix}ping_${dateNow}`,    text: '🏓 Ping'    },
                        { id: `${prefix}uptime_${dateNow}`,  text: '⏱️ Uptime'  },
                        { id: `${prefix}restart_${dateNow}`, text: '🔄 Restart' },
                    ],
                }, { quoted: msg });
            } else {
                await sock.sendMessage(chatId, { text: `${text}\n\n${footer}` }, { quoted: msg });
                return;
            }

            // Button IDs are handled once by handler.js. Do not install a
            // second messages.upsert dispatcher here: it caused duplicate
            // command execution and listener accumulation.

        } catch (error) {
            console.error('[botstatus] error:', error);
            await extra.reply(`❌ Error: ${error.message}`);
        }
    }
};
