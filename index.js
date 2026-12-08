/**
 * A WhatsApp Bot
 * Built on Baileys | Inspired by TEDDY-XMD-ULTRA structure
 */
// ─── Nuclear shutdown chain — MUST run first ────────────────────────────────
// If .shutdown was triggered before the last restart, this re-kills the
// process (exit 44) until the 3-kill chain is complete (utils/shutdown.js).
// Synchronous, fail-open, zero heavy deps — no other line of index.js runs
// during an active chain.
require('./utils/shutdown').enforceShutdownChain();

// ─── Suppress pg SSL compatibility warning ──────────────────────────
process.on('warning', (warning) => {
    const message = String(warning?.message || '');

    if (
        warning?.code === 'SECURITY WARNING' ||
        message.includes('SECURITY WARNING') ||
        message.includes('The SSL modes') ||
        message.includes('pg-connection-string')
    ) {
        return;
    }

    // Keep all other warnings visible
    console.warn(warning);
});
// --- Environment Setup ---
require('dotenv').config();

// config.js is normally shipped beside index.js. Some hosting loaders cache
// only the runtime entrypoint, so do not let a missing optional deployment
// defaults file prevent the bot from starting. Database-backed settings remain
// authoritative; these values are only startup defaults.
let deployConfig;
try {
    deployConfig = require('./config');
} catch (error) {
    if (error?.code !== 'MODULE_NOT_FOUND' || !String(error.message || '').includes('./config')) {
        throw error;
    }
    console.warn('[CONFIG] ./config.js is missing from the runtime package; using environment-safe defaults.');
    const envBool = (name, fallback = false) => {
        const value = process.env[name];
        if (value == null || value === '') return fallback;
        return /^(1|true|yes|on)$/i.test(String(value).trim());
    };
    const choice = (value, allowed, fallback) => {
        const normalized = String(value ?? '').trim().toLowerCase();
        return allowed.includes(normalized) ? normalized : fallback;
    };
    deployConfig = Object.freeze({
        deploymentSettings: Object.freeze({
            botName: process.env.BOT_NAME,
            autoRead: process.env.AUTOREAD == null ? undefined : envBool('AUTOREAD', true),
            autoReact: process.env.AUTOREACT == null ? undefined : envBool('AUTOREACT', false),
            antieditMode: process.env.ANTIEDIT_MODE,
            antideleteStatus: process.env.ANTIDELETE_STATUS == null ? undefined : envBool('ANTIDELETE_STATUS', false),
            alwaysOnline: process.env.ALWAYS_ONLINE == null ? undefined : envBool('ALWAYS_ONLINE', false),
            fontStyle: process.env.FONT_STYLE,
            readReceipts: process.env.READ_RECEIPTS,
            autoReadMode: process.env.AUTOREAD_MODE,
            autoBio: process.env.AUTO_BIO == null ? undefined : envBool('AUTO_BIO', false),
            autoSticker: process.env.AUTO_STICKER == null ? undefined : envBool('AUTO_STICKER', false),
            autoTyping: process.env.AUTO_TYPING == null ? undefined : envBool('AUTO_TYPING', false),
            autoRecording: process.env.AUTO_RECORDING == null ? undefined : envBool('AUTO_RECORDING', false),
            autoRecordType: process.env.AUTO_RECORDTYPE == null ? undefined : envBool('AUTO_RECORDTYPE', false),
            autoStatusEmoji: process.env.AUTOREACTSTATUS_EMOJI || process.env.AUTOSTATUS_EMOJI,
            autoStatusEmojiPool: undefined,
            autoStatusView: process.env.AUTOSTATUSVIEW == null ? undefined : envBool('AUTOSTATUSVIEW', true),
            autoStatusRandomEmoji: process.env.AUTOREACTSTATUS_RANDOM == null ? undefined : envBool('AUTOREACTSTATUS_RANDOM', false)
        }),
        botMode: choice(process.env.BOT_MODE || process.env.MODE || (envBool('SELF_MODE') ? 'self' : 'public'), ['public', 'private', 'group', 'pm', 'self'], 'public'),
        antideleteMode: choice(process.env.ANTIDELETE_MODE, ['off', 'chat', 'private'], 'private'),
        statusMode: choice(process.env.STATUS_MODE, ['off', 'typing', 'recording', 'recordtype'], 'off')
    });
}

// TEDDY-XMD-ULTRA branding defaults.
global.TEDDY_BRAND = Object.freeze({ name: 'TEDDY-XMD-ULTRA', developer: 'Teddy', developerNumber: '254799963583', newsletterJid: '120363421104812135@newsletter', imageUrl: 'https://url.bmbxmd.workers.dev/1JNK9.jpg' });

// ─── ffmpeg wiring ───────────────────────────────────────────────────────────
// fluent-ffmpeg (utils/sticker.js, commands/owner/groupstatus.js) invokes a
// bare "ffmpeg" by default. Point it at the same resolved binary every other
// call site uses, and warn loudly at boot if no binary was found at all —
// otherwise sticker/media conversion fails deep inside a command with a
// confusing "ffmpeg: not found" (e.g. Heroku without the ffmpeg buildpack).
// ffmpegPath is a FUNCTION: it resolves per call and self-heals — once the
// runtime provisioner finishes, the next conversion picks up the binary with
// no restart. fluent-ffmpeg (this version) only accepts a fixed string, so it
// gets the boot-time resolution; the direct exec/spawn paths all re-resolve.
const FFMPEG_PATH = require('./utils/ffmpegPath');
require('fluent-ffmpeg').setFfmpegPath(FFMPEG_PATH());
const { ensureFfmpegRuntime } = require('./utils/ffmpegRuntime');
if (FFMPEG_PATH() === 'ffmpeg') {
    // No usable binary at boot — self-provision in the background (never
    // blocks startup). The resolver re-checks on every call, so the freshly
    // downloaded data/ffmpeg/ffmpeg binary is picked up mid-process.
    ensureFfmpegRuntime();
}
if (FFMPEG_PATH() === 'ffmpeg') {
    console.log('[ BOOT ] WARNING: no ffmpeg binary found (PATH, /usr/bin, /usr/local/bin, data/ffmpeg, ffmpeg-static). Sticker/media conversion may fail until the runtime binary finishes downloading.');
} else {
    console.log(`[ BOOT ] ffmpeg resolved: ${FFMPEG_PATH()}`);
}

// ─── Uptime Synchronization ──────────────────────────────────────────────────
// TEDDY_START_TIME (from supervisor) makes process.uptime() reflect total system uptime, not just this process.
if (process.env.TEDDY_START_TIME) {
    const startTime = parseInt(process.env.TEDDY_START_TIME);
    process.uptime = () => (Date.now() - startTime) / 1000;
}

// ─── Raw Output Suppression ───────────────────────────────────────────────────
// Filters recoverable Bad MAC / SessionEntry noise that libsignal prints directly to stdout/stderr, bypassing Pino.
const originalWrite = process.stdout.write;
const originalWriteError = process.stderr.write;
const originalLog = console.log;
let suppressSignalStackUntil = 0;

const SIGNAL_NOISE_PATTERNS = [
    'closing session: sessionentry',
    'sessionentry {',
    'failed to decrypt message with any known session',
    'session error: error: bad mac',
    'bad mac error: bad mac',
    'decrypted message with closed session',
    'incoming prekey bundle',
];

function outputText(chunk) {
    if (typeof chunk === 'string') return chunk;
    if (Buffer.isBuffer(chunk)) return chunk.toString('utf8');
    try { return String(chunk); } catch (_) { return ''; }
}

function shouldSuppressSignalNoise(chunk) {
    const message = outputText(chunk);
    const lower = message.toLowerCase();
    const isKnownNoise = SIGNAL_NOISE_PATTERNS.some((pattern) => lower.includes(pattern));

    if (isKnownNoise) {
        // Also suppress the following stack frames libsignal prints as separate writes.
        suppressSignalStackUntil = Date.now() + 2500;
        return true;
    }

    const isLibsignalFrame =
        lower.includes('/libsignal/') ||
        lower.includes('session_cipher.js') ||
        lower.includes('queue_job.js') ||
        /^\s*at\s/.test(message) ||
        lower.trim() === '...';

    return Date.now() < suppressSignalStackUntil && isLibsignalFrame;
}

function acknowledgeSuppressedWrite(encoding, callback) {
    const done = typeof encoding === 'function' ? encoding : callback;
    if (typeof done === 'function') {
        try { done(); } catch (_) {}
    }
    return true;
}

process.stdout.write = function (chunk, encoding, callback) {
    if (shouldSuppressSignalNoise(chunk)) {
        return acknowledgeSuppressedWrite(encoding, callback);
    }
    return originalWrite.apply(this, arguments);
};

process.stderr.write = function (chunk, encoding, callback) {
    if (shouldSuppressSignalNoise(chunk)) {
        return acknowledgeSuppressedWrite(encoding, callback);
    }
    return originalWriteError.apply(this, arguments);
};

console.log = function (message, ...optionalParams) {
    if (shouldSuppressSignalNoise(message)) return;
    originalLog.apply(console, [message, ...optionalParams]);
};

const fs = require('fs')
// DEBUG=true → verbose boot ladder (session resolution steps). Default: outcomes only.
const BOOT_DEBUG = /^(1|true|yes|on)$/i.test(String(process.env.DEBUG || ''))
const chalk = require('chalk')
const path = require('path')
const os = require('os')
const crypto = require('crypto')

const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    jidNormalizedUser,
    makeCacheableSignalKeyStore,
    delay
} = require('@whiskeysockets/baileys')

const NodeCache = require('node-cache')
const pino = require('pino')
const readline = require('readline')
const { rmSync } = require('fs')
const moment = require('moment-timezone')
const lolcatjs = require('lolcatjs')
const { normalizeJidWithLid } = require('./utils/jidHelper')
const { runFileSweep, startScheduledCleanups, stopScheduledCleanups } = require('./utils/cleanup')
const { createMessageStore } = require('./utils/messageStore')
const { applyFont } = require('./utils/fontConverter')
const {
    atomicWriteFile,
    createDiskManager,
} = require('./utils/teddyDb/runtimeProtection')
const teddyDatabase = require('./database')
const pgAdapter = require('./utils/teddyDb/pgAdapter')
const mongoAdapter = require('./utils/teddyDb/mongoAdapter')
const replayDrain = require('./utils/teddyDb/replayDrain')
const {
    useSQLiteAuthState,
    getSQLiteAuthStats,
    validateSQLiteAuth,
    migrateFilesToSQLite,
    finalizePendingFileMigration,
    cleanupSessionQuarantines,
    getSessionIdFingerprint,
    setSessionIdFingerprint,
    getSessionIdRevokedFingerprint,
    setSessionIdRevokedFingerprint,
    getAuthSource,
    setAuthSource,
    isAuthConnectionVerified,
    setAuthConnectionVerified,
    isLocallyVerifiedAuth,
    hasVerifiedSQLiteAuth,
    clearSQLiteAuth,
    invalidateSQLiteAuth,
} = require('./utils/teddyDb/auth-state')
const sessionServer = require('./utils/teddyDb/sessionServer')
const { wrapSockSanitized } = require('./utils/sanitizeUserText')

process.env.PUPPETEER_SKIP_DOWNLOAD = 'true'
process.env.PUPPETEER_SKIP_CHROMIUM_DOWNLOAD = 'true'

// ─── Centralized Logger ───────────────────────────────────────────────────────

function log(message, color = 'white', isError = false) {
    require('./utils/consoleTheme').log(message, color, isError)
}
global.log = log;

// Console redaction — never print bot tokens or phone numbers in plaintext
const { maskNumber, maskBotId } = require('./utils/redact');

// ─── One-box Startup Report ──────────────────────────────────────────────────

const STARTUP_REPORT_WIDTH = 62

function startupPlain(value) {
    return String(value ?? '')
        .replace(/\r?\n/g, ' ')
        .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
}

function startupFit(value, width) {
    const text = startupPlain(value)
    return text.length > width
        ? `${text.slice(0, Math.max(0, width - 1))}…`
        : text.padEnd(width)
}

function startupStatusIcon(status) {
    const normalized = String(status || '').toLowerCase()
    if (['ok', 'ready', 'connected', 'active', 'online', 'enabled', 'passed'].includes(normalized)) {
        return chalk.green('✓')
    }
    if (['warn', 'warning', 'degraded', 'fallback', 'connecting'].includes(normalized)) {
        return chalk.yellow('!')
    }
    if (['off', 'disabled', 'not_set', 'unavailable', 'error', 'failed'].includes(normalized)) {
        return chalk.red('×')
    }
    return chalk.cyan('•')
}

function startupStatusText(status, label) {
    const normalized = String(status || '').toLowerCase()
    const text = label || status || 'unknown'
    if (['ok', 'ready', 'connected', 'active', 'online', 'enabled', 'passed'].includes(normalized)) {
        return chalk.green(text)
    }
    if (['warn', 'warning', 'degraded', 'fallback', 'connecting'].includes(normalized)) {
        return chalk.yellow(text)
    }
    if (['off', 'disabled', 'not_set', 'unavailable', 'error', 'failed'].includes(normalized)) {
        return chalk.red(text)
    }
    return chalk.cyan(text)
}

function startupRow(label, value, status) {
    const left = startupFit(label, 18)
    const right = status
        ? `${startupStatusIcon(status)} ${startupStatusText(status, value)}`
        : startupPlain(value)
    return `│  ${chalk.gray(left)} : ${right}`
}

function startupHeading(title) {
    return `│  ${chalk.cyan.bold(`◆ ${title}`)}`
}

function startupSeparator() {
    return `│  ${chalk.gray('─'.repeat(STARTUP_REPORT_WIDTH - 4))}`
}

function startupToggleValue(enabled) {
    return enabled ? chalk.green('•ON') : chalk.red('•OFF')
}

function startupTogglePair(leftLabel, leftEnabled, rightLabel, rightEnabled) {
    const left = `${chalk.gray(startupFit(leftLabel, 12))} ${startupToggleValue(leftEnabled)}`
    const right = `${chalk.gray(startupFit(rightLabel, 12))} ${startupToggleValue(rightEnabled)}`
    return `│  ${left} ${chalk.gray('│')} ${right}`
}

function normalizeStartupPostgres(postgres = {}) {
    if (postgres.available || postgres.ready) {
        return { ...postgres, status: 'connected', label: 'connected' }
    }
    return { ...postgres, status: 'disabled', label: 'not set' }
}

function getStartupToggleState() {
    const db = teddyDatabase
    const statusSettings = db.loadSettings?.() || {}
    const _presence = (() => { try { return require('./utils/presenceSettings').getModes(); } catch (_) { return { pm: 'off', group: 'off' }; } })();
    const _anyTyping = _presence.pm === 'typing' || _presence.group === 'typing';
    const _anyRecording = _presence.pm === 'recording' || _presence.group === 'recording' || _presence.pm === 'recordtype' || _presence.group === 'recordtype';
    const _anyRecordType = _presence.pm === 'recordtype' || _presence.group === 'recordtype';
    const autoReact = (() => {
        try {
            return Boolean(require('./utils/autoReact').load().enabled)
        } catch (_) {
            return Boolean(db.getBotSetting?.('autoReact') ?? teddyDatabase.getBotSetting('autoReact'))
        }
    })()
    // Auto-download status source of truth: SQLite bot_settings.
    const autoDownload = Boolean(db.getAutoDownloadStatusSettings().enabled)
    // Anti-feature config is read directly from SQLite; no JSON fallback.
    const antideleteMode = db.getAntideleteMode()
    const antideleteStatus = db.isAntideleteStatusEnabled()

    return {
        autoStatusView: Boolean(statusSettings.enabled),
        autoStatusReact: Boolean(statusSettings.react),
        autoTyping: _anyTyping,
        autoRecording: _anyRecording,
        autoRecordType: _anyRecordType,
        autoDownload,
        alwaysOnline: Boolean(db.getBotSetting?.('alwaysOnline')),
        antideleteStatus,
        autoReact,
        antiDelete: antideleteMode !== 'off',
    }
}


function printStartupReport(data = {}) {
    const now = data.time || new Date().toLocaleTimeString();
    const platform = data.platform || os.platform();
    const mode = String(data.mode || 'public').toUpperCase();
    const commandCount = data.commandCount ?? '—';
    
    // Get database info
    const dbInfo = data.databaseInfo || getExternalDatabaseStatus();
    
    // Build database rows
    let databaseRows = [
        startupHeading('DATABASE'),
        startupRow('SQLite', data.sqliteLabel || 'ready', data.sqliteStatus || 'ready'),
        startupRow('Driver', data.sqliteDriver || 'sql.js-fallback'),
        startupRow('Schema', data.schemaVersion ? `v${data.schemaVersion}` : '—'),
        startupRow('Integrity', data.integrityLabel || 'passed', data.integrityStatus || 'passed'),
    ];
    
    // Show both remote adapters when none is configured; once configured, show only that one.
    const configuredExternal = (dbInfo.databases || []).filter((entry) => entry.configured)
    databaseRows.push(startupSeparator());
    databaseRows.push(startupHeading(
        configuredExternal.length > 0 ? 'EXTERNAL DATABASE' : 'EXTERNAL DATABASES'
    ));

    if (configuredExternal.length === 0) {
        for (const entry of dbInfo.databases || []) {
            databaseRows.push(startupRow(entry.name, 'not configured', 'not_set'));
        }
    } else {
        for (const entry of configuredExternal) {
            databaseRows.push(startupRow(
                entry.name,
                entry.connected ? 'connected' : 'unavailable — SQLite fallback',
                entry.connected ? 'connected' : 'warning'
            ));
        }
    }
    
    const lines = [
        `┌${'─'.repeat(48- 2)}┐`,
        `┃${chalk.cyan('┏━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┓').padEnd(10 - 1)}┃`,
        `┃${chalk.white.bold('        🤖 TEDDY X (•ˇ_ˇ•) ULTRA STARTING...').padEnd(66 - 1)}┃`,
        `┃${chalk.cyan('┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┛').padEnd(10 - 1)}┃`,
        `├${'─'.repeat(48 - 2)}┤`,
        startupHeading('SYSTEM'),
        startupRow('Platform', platform),
        startupRow('Node.js', data.nodeVersion || process.version),
        startupRow('Time', now),
        startupRow('Startup', data.startupTime || '—'),
        startupSeparator(),
        startupHeading('CONFIGURATION'),
        startupRow('Prefix', data.prefix ?? '.'),
        startupRow('Mode', mode, 'active'),
        startupRow('Owner', data.owner || 'configured'),
        startupRow('Commands', `${commandCount} loaded${data.aliasCount ? ` (+${data.aliasCount} aliases)` : ''}`, 'ready'),
        startupSeparator(),
        ...databaseRows,
        startupSeparator(),
        startupHeading('TOGGLES'),
        startupTogglePair('Status View', data.toggles?.autoStatusView, 'Status React', data.toggles?.autoStatusReact),
        startupTogglePair('Typing', data.toggles?.autoTyping, 'Recording', data.toggles?.autoRecording),
        startupTogglePair('Record+Type', data.toggles?.autoRecordType, 'Auto-Save', data.toggles?.autoDownload),
        startupTogglePair('Auto-React', data.toggles?.autoReact, 'Always-On', data.toggles?.alwaysOnline),
        startupTogglePair('Anti-Delete', data.toggles?.antiDelete, 'Anti-Status', data.toggles?.antideleteStatus),
        startupSeparator(),
        startupHeading('RUNTIME PROTECTION'),
        startupRow('Disk manager', data.diskManagerLabel || 'active', data.diskManagerStatus || 'active'),
        startupRow('Atomic writes', data.atomicWritesLabel || 'enabled', data.atomicWritesStatus || 'enabled'),
        startupRow('Cache limits', data.cacheLabel || 'enabled', data.cacheStatus || 'enabled'),
        startupRow('Telemetry', data.telemetryLabel || 'enabled', data.telemetryStatus || 'enabled'),
        startupRow('Shutdown', data.shutdownLabel || 'protected', data.shutdownStatus || 'active'),
        startupSeparator(),
        startupHeading('AUTHENTICATION'),
        startupRow('Session', data.sessionLabel || 'restored', data.sessionStatus || 'ready'),
        startupRow('Auth source', data.authSource || 'SQLite'),
        startupRow('Signal keys', data.signalKeysLabel || 'verified', data.signalKeysStatus || 'ready'),
        startupRow('Session Srv', data.sessionServerLabel || 'not set', data.sessionServerStatus || 'off'),
        startupSeparator(),
        startupHeading('CONNECTION'),
        startupRow('WhatsApp', data.whatsappLabel || 'connecting', data.whatsappStatus || 'connecting'),
        startupRow('Account', data.accountLabel || 'hidden', data.accountStatus),
        startupRow('Group join', data.groupJoinLabel || 'not set', data.groupJoinStatus),
        `│  ${chalk.gray('─'.repeat(49 - 4))}`,
        `│  ${chalk.gray.bold('(•ˇ_ˇ•)  TEDDY SYSTEM REPORT SUMMARY   (•ˇ_ˇ•)')}`,
  `│  ${chalk.gray('─'.repeat(49- 4))}`,
        `┗${'━'.repeat(46)}┛`,
    ];
    
    console.log(lines.join('\n'));
    
    // Log remote adapter state without exposing connection strings.
    const configuredExternalForLog = (dbInfo.databases || []).filter((entry) => entry.configured)
    const connectedExternal = configuredExternalForLog.filter((entry) => entry.connected)
    if (connectedExternal.length > 0) {
        log(`[ DATABASE ] External database connected: ${connectedExternal.map((entry) => entry.name).join(', ')}`, 'green');
    }
    if (configuredExternalForLog.some((entry) => !entry.connected)) {
        log('[ DATABASE ] A configured external database is unavailable; using SQLite safely.', 'yellow');
    }
    if (configuredExternalForLog.length === 0) {
        log('[ DATABASE ] No external database configured (using SQLite only)', 'cyan');
    }
}

// ─── Global Flags ─────────────────────────────────────────────────────────────

global.isBotConnected = false
global.connectDebounceTimeout = null
global.errorRetryCount = 0
    
global.isReconnecting = false   // Guard: prevents concurrent reconnect loops
global._consecutive500Count = 0  // Guard: only clear session after 3 real 500s in a row
global._conflictCount = 0       // Consecutive 409/440 device-conflict reconnects
global._lastConflictLogTime = 0 // Track when we last logged a conflict
global._suppressedConflictCount = 0 // Count suppressed messages
global._conflictSummaryTimer = null // Timer for summary message    
global._reconnectTimer = null
global._shutdownRequested = false
global.startupReportPrinted = false

// Use supervisor start time if available for continuous uptime tracking
global.startupStartedAt = process.env.TEDDY_START_TIME 
    ? parseInt(process.env.TEDDY_START_TIME) 
    : Date.now()

// Track active intervals so we can clear them on reconnect
global._activeIntervals = []

// ─── Dashboard state ──────────────────────────────────────────────────
global.botState   = 'disconnected'
global.currentSock = null
global.connectedAt = null

// ─── Paths ────────────────────────────────────────────────────────────────────

global.__CORE__ = __dirname
global.__ROOT__ = __dirname


// ─── Apply Persisted Runtime Settings ─────────────────────────────────────────
// Must run after teddyDatabase.ready — running earlier races the sql.js fallback.
async function applyPersistedRuntimeSettings() {
    try {
        await teddyDatabase.ready;
        const db = teddyDatabase;
        // Seed deployment defaults only when the corresponding SQLite setting
        // has never been explicitly saved. Commands remain authoritative later.
        const stored = db.getStoredBotSettings();
        if (!Object.prototype.hasOwnProperty.call(stored, 'mode')) {
            db.setBotMode(deployConfig.botMode);
        }
        if (!Object.prototype.hasOwnProperty.call(stored, 'antideleteMode')) {
            db.setAntideleteMode(deployConfig.antideleteMode);
        }
        // Apply every explicitly configured app.json/environment setting to
        // SQLite once. Values already changed by owner commands are preserved.
        for (const [settingKey, settingValue] of Object.entries(deployConfig.deploymentSettings || {})) {
            if (settingValue === undefined || settingValue === null || settingValue === '') continue;
            if (!Object.prototype.hasOwnProperty.call(stored, settingKey)) {
                db.setBotSetting(settingKey, settingValue);
            }
        }
        const presenceStored = Object.prototype.hasOwnProperty.call(stored, 'presencePm') ||
            Object.prototype.hasOwnProperty.call(stored, 'presenceGroup');
        if (!presenceStored) {
            const presence = require('./utils/presenceSettings');
            let initialPresence = deployConfig.statusMode;
            // Also support individual app.json flags; recordtype has priority
            // over recording, which has priority over typing.
            if (process.env.AUTO_RECORDTYPE != null && /^(1|true|yes|on)$/i.test(process.env.AUTO_RECORDTYPE)) initialPresence = 'recordtype';
            else if (process.env.AUTO_RECORDING != null && /^(1|true|yes|on)$/i.test(process.env.AUTO_RECORDING)) initialPresence = 'recording';
            else if (process.env.AUTO_TYPING != null && /^(1|true|yes|on)$/i.test(process.env.AUTO_TYPING)) initialPresence = 'typing';
            if (initialPresence !== 'off') presence.setMode(initialPresence);
        }
        // config.js is gone; every caller reads database.getBotSetting() directly.
        // Only presence flags still need mirroring (owned by presenceSettings).
        try {
          const _m = require('./utils/presenceSettings').getModes();
          teddyDatabase.setBotSetting('autoTyping', _m.pm === 'typing' || _m.group === 'typing');
          teddyDatabase.setBotSetting('autoRecording', _m.pm === 'recording' || _m.group === 'recording' || _m.pm === 'recordtype' || _m.group === 'recordtype');
          teddyDatabase.setBotSetting('autoRecordType', _m.pm === 'recordtype' || _m.group === 'recordtype');
        } catch (_) {}

        // Custom menu images stay in SQLite and are decoded by commands/general/menu.js.
    } catch (e) {
        log(`[ SETTINGS ] Could not load runtime settings: ${e.message}`, 'yellow');
    }
}

// Loaded only after database.ready in main(), since command modules may read
// database-backed settings at require-time.
let handler = null
const { saveSession, getSession, clearSession } = teddyDatabase

const sessionDir = path.join(__dirname, teddyDatabase.SESSION_NAME || 'session')
const credsPath = path.join(sessionDir, 'creds.json')
const envPath = path.join(process.cwd(), '.env')
// Login metadata and session-ID fingerprints live in SQLite metadata.
// Raw SESSION_ID values remain environment-only secrets.

// ─── Auto-generate .env if missing ────────────────────────────────────────────
if (!fs.existsSync(envPath)) {
    const defaultEnv = [
        '# TEDDY-XMD-ULTRA — Environment Variables',
        `# Official session mechanism: pair at ${sessionServer.getServerUrl()}/pair`,
        '# and paste your TEDDY-XMD~ Session ID here.',
        'SESSION_ID=',
        '',
        '# Optional: override bot port (default 5000)',
        '# PORT=5000',
        '',
        '# Optional: HTTPS for the web chat camera (needs a real certificate, e.g. Let\'s Encrypt)',
        '# WEB_TLS_CERT=/path/to/fullchain.pem',
        '# WEB_TLS_KEY=/path/to/privkey.pem',
    ].join('\n')
    atomicWriteFile(envPath, defaultEnv, 'utf8')
    log('[ .env ] No .env file found — created with default template.', 'green')
}

// ─── Direct .env SESSION_ID reader ───────────────────────────────────────────
function readSessionIDFromEnv() {
    try {
        if (!fs.existsSync(envPath)) return ''
        const lines = fs.readFileSync(envPath, 'utf8').split('\n')
        for (const line of lines) {
            const trimmed = line.trim()
            if (trimmed.startsWith('#') || !trimmed.startsWith('SESSION_ID=')) continue
            // Everything after the first '=' is the value (keeps '=' inside base64)
            const value = trimmed.slice('SESSION_ID='.length).trim()
            return value
        }
    } catch (e) {
        log(`[ .env ] Failed to read SESSION_ID: ${e.message}`, 'red', true)
    }
    return ''
}

// Inject the directly-read value into process.env so the rest of the code sees it
const _rawSessionID = readSessionIDFromEnv()
// A non-empty local .env value overrides the platform value; empty leaves platform secrets intact.
if (_rawSessionID) process.env.SESSION_ID = _rawSessionID

// Retry state is stored in SQLite KV through database.js.

function getPersistedSessionErrorState() {
    try {
        return teddyDatabase.getSessionErrorState()
    } catch (error) {
        log(`Error loading session retry state: ${error.message}`, 'red', true)
        return { count: 0, last_error_timestamp: 0 }
    }
}

function setPersistedSessionErrorState(state) {
    try {
        return teddyDatabase.setSessionErrorState(state)
    } catch (error) {
        log(`Error saving session retry state: ${error.message}`, 'red', true)
        return { count: 0, last_error_timestamp: 0 }
    }
}

function clearPersistedSessionErrorState() {
    try {
        teddyDatabase.clearSessionErrorState()
        return true
    } catch (error) {
        log(`Failed to clear session retry state: ${error.message}`, 'red', true)
        return false
    }
}

// ─── Cleanup Functions ────────────────────────────────────────────────────────

function clearSessionFiles() {
    try {
        log('[ CLEARING ] session folder...', 'blue')
        if (fs.existsSync(sessionDir)) {
            const quarantinePath = `${sessionDir}.quarantine-${Date.now()}`
            try {
                fs.renameSync(sessionDir, quarantinePath)
                log(`[ SESSION ] Previous auth preserved at ${path.basename(quarantinePath)}.`, 'yellow')
            } catch (renameError) {
                log(`[ SESSION ] Could not quarantine old auth: ${renameError.message}`, 'yellow')
                rmSync(sessionDir, { recursive: true, force: true })
            }
        }
        teddyDatabase.clearStoredLoginMethod()
        clearPersistedSessionErrorState()
        global.errorRetryCount = 0
        clearSession()
        clearSQLiteAuth(teddyDatabase._db, 'session-cleared')
        // Prevent an older remote auth state from lingering after a deliberate logout.
        teddyDatabase.clearRemoteAuthState()
        clearSessionIdFingerprint()
        teddyDatabase.markDatabaseDirty('session-cleared')
        log('[ SESSION ] files cleared successfully.', 'green')
    } catch (e) {
        log(`Failed to clear session files: ${e.message}`, 'red', true)
    }
}

// Filesystem sweeps (root junk + temp/) live in utils/cleanup.js — the janitor.
// runFileSweep() is the entry point used by the 10-min schedule, the low-disk
// emergency path and the ENOSPC handler.

let diskManager = null
function runEmergencyCleanup() {
    // Anti-delete records are SQLite-backed and bounded by database maintenance.
    try { teddyDatabase.pruneAntideleteData?.() } catch (_) {}
    try { runFileSweep(null) } catch (_) {}
    try { cleanupExpiredSessionQuarantines('low-disk cleanup') } catch (_) {}
    try { Promise.resolve(teddyDatabase.flushBackup?.()).catch(() => {}) } catch (_) {}
}

diskManager = createDiskManager({
    root: __dirname,
    cleanup: ({ aggressive }) => {
        runEmergencyCleanup()
        log(`[ DISK ] Low storage detected; ${aggressive ? 'emergency ' : ''}cleanup completed.`, 'yellow')
    },
})
global.diskManager = diskManager

// ─── Readline ─────────────────────────────────────────────────────────────────

const rl = process.stdin.isTTY
    ? readline.createInterface({ input: process.stdin, output: process.stdout })
    : null
const question = (text) => rl
    ? new Promise(resolve => rl.question(text, resolve))
    : Promise.resolve('')

// ─── Session Helpers ──────────────────────────────────────────────────────────

async function saveLoginMethod(method) {
    return teddyDatabase.setStoredLoginMethod(method)
}

async function getLastLoginMethod() {
    return teddyDatabase.getStoredLoginMethod()
}

function clearLoginMethod() {
    return teddyDatabase.clearStoredLoginMethod()
}

function sessionExists() {
    return fs.existsSync(credsPath)
}

function fingerprintSessionId(sessionId) {
    return crypto.createHash('sha256').update(String(sessionId)).digest('hex')
}

function hasUsableFileSession() {
    if (!sessionExists()) return false
    try {
        const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'))
        return !!(creds && typeof creds === 'object' && (
            creds.noiseKey ||
            creds.signedIdentityKey ||
            creds.registrationId ||
            creds.registered === true
        ))
    } catch (_) {
        return false
    }
}

function rememberSessionIdFingerprint(fingerprint) {
    if (!fingerprint) return false

    setSessionIdFingerprint(teddyDatabase._db, fingerprint)
    const persisted = getSessionIdFingerprint(teddyDatabase._db)
    if (persisted !== fingerprint) {
        // Never print the fingerprint itself — presence check is enough to diagnose.
        log('[ AUTH META ] SESSION_ID fingerprint could not be verified in SQLite.', 'red', true)
        return false
    }

    teddyDatabase.markDatabaseDirty('session-id-fingerprint')
    return true
}

function clearSessionIdFingerprint() {
    setSessionIdFingerprint(teddyDatabase._db, null)
    teddyDatabase.markDatabaseDirty('session-id-fingerprint-cleared')
}

function markSessionIdFingerprintRevoked(fingerprint) {
    if (!fingerprint) return
    setSessionIdRevokedFingerprint(teddyDatabase._db, fingerprint)
    teddyDatabase.markDatabaseDirty('session-id-revoked')
}

function clearRevokedSessionIdFingerprint() {
    setSessionIdRevokedFingerprint(teddyDatabase._db, null)
    teddyDatabase.markDatabaseDirty('session-id-revocation-cleared')
}

function cleanupExpiredSessionQuarantines(source = 'startup') {
    const result = cleanupSessionQuarantines(sessionDir)
    if (result.removed.length > 0) {
        const details = []
        if (result.removedByRetention) details.push(`${result.removedByRetention} expired`)
        if (result.removedByLimit) details.push(`${result.removedByLimit} over limit`)
        log(
            `[ SESSION ] Removed ${result.removed.length} quarantine(s) during ${source}${details.length ? ` (${details.join(', ')})` : ''}.`,
            'yellow'
        )
    }
    return result
}

// A new SESSION_ID replaces file auth once; the old directory is kept as a
// short-lived quarantine backup, never deleted during the swap.
function quarantineCurrentSessionForReplacement() {
    if (!fs.existsSync(sessionDir)) return null
    try {
        const entries = fs.readdirSync(sessionDir)
        if (entries.length === 0) {
            fs.rmSync(sessionDir, { recursive: true, force: true })
            return null
        }
        const quarantinedPath = `${sessionDir}.quarantine-${Date.now()}`
        fs.renameSync(sessionDir, quarantinedPath)
        return quarantinedPath
    } catch (error) {
        throw new Error(`Could not preserve the current session directory: ${error.message}`)
    }
}

// ─── Session Format Validator ─────────────────────────────────────────────────
// Only accepted format: TEDDY-XMD~ + 4-20 letters/digits. Legacy prefixes were retired.

// Session ID format: TEDDY-XMD~ + 4-20 letters/digits (minted by the Session Server).
const SESSION_ID_PREFIX_RE = /^TEDDY-XMD~/i
const LEGACY_SESSION_PREFIXES = ['TEDDY-MD:~', 'Ultra-X:~', 'Teddy-Ultra:~', 'Teddy::~', 'ultra-x:~', 'TEDDY-XMD-ULTRA:~']

async function checkAndHandleSessionFormat() {
    const sessionId = process.env.SESSION_ID
    if (sessionId && sessionId.trim() !== '') {
        if (LEGACY_SESSION_PREFIXES.some(p => sessionId.trim().startsWith(p))) {
            log(chalk.black.bgRedBright('[ERROR]: The raw-session SESSION_ID format was RETIRED.'), 'white')
            log(chalk.white.bgRedBright('Your SESSION_ID is an old Ultra-X:~/TEDDY-MD:~/Teddy-Ultra:~ base64 string.'), 'white')
            log(chalk.white.bgRedBright('These no longer work. Migrate now:'), 'white')
            log(chalk.white.bgRedBright(`  1. Pair at ${sessionServer.getServerUrl()}/pair`), 'white')
            log(chalk.white.bgRedBright('  2. Set SESSION_ID to your new TEDDY-XMD~ Session ID'), 'white')
            log(chalk.white.bgRedBright('  3. Restart the bot. Exiting in 30 seconds...'), 'white')
            await delay(30000)
            process.exit(1)
        }
        if (!SESSION_ID_PREFIX_RE.test(sessionId.trim())) {
            log(chalk.black.bgYellowBright('[ERROR]: Invalid SESSION_ID format.'), 'white')
            log(chalk.black.bgYellowBright('[SESSION ID] Must be a TEDDY-XMD~ Session ID (e.g. TEDDY-XMD~ab12cd).'), 'white')
            log(chalk.black.bgYellowBright(`Get one at ${sessionServer.getServerUrl()}/pair — then restart. Exiting in 20 seconds...`), 'white')
            await delay(20000)
            process.exit(1)
        }
    }
}

// ─── Download Session from SESSION_ID ─────────────────────────────────────────

async function downloadSessionData() {
    await fs.promises.mkdir(sessionDir, { recursive: true })
    if (!fs.existsSync(credsPath) && global.SESSION_ID) {
        const sid = global.SESSION_ID
        // Session IDs restore through the Session Server flow only; the legacy raw-session download path was retired.
        if (sessionServer.isTeddyHandle(sid)) return
        log('[ SESSION ] The raw-session SESSION_ID download path was retired. '
          + `Pair at ${sessionServer.getServerUrl()}/pair and use a TEDDY-XMD~ Session ID.`, 'red', true)
        process.exit(1)
    }
}

// ─── Restore Session from Database ────────────────────────────────────────────

async function restoreSessionFromDB() {
    if (sessionExists()) return false // already on disk, nothing to do
    const b64 = getSession()
    if (!b64) return false
    try {
        await fs.promises.mkdir(sessionDir, { recursive: true })
        const data = Buffer.from(b64, 'base64')
        JSON.parse(data.toString('utf8')) // validate
        atomicWriteFile(credsPath, data)
        return true
    } catch (e) {
        log(`⚠️ DB session restore failed`, 'yellow')
        clearSession()
        return false
    }
}


// ─── Login Method Selector ────────────────────────────────────────────────────

async function getLoginMethod() {
    const lastMethod = await getLastLoginMethod()
    if (lastMethod && sessionExists()) {
        return lastMethod
    }

    if (!sessionExists() && lastMethod) {
        clearLoginMethod()
    }

    if (!process.stdin.isTTY) {
        log('❌ No SESSION_ID found and no TTY available for interactive login.', 'red')
        process.exit(1)
    }

    log('Choose Any WhatsApp Login method:', 'green')
    log('1. ✓Enter Session ID', 'yellow')
    log('2. ✓Enter Phone Number', 'yellow')

    let choice = await question(chalk.greenBright('\nYour choice (1 or 2): '))
    choice = choice.trim()

    if (choice === '1') {
        log(`\nEnter your Session ID — get it at ${sessionServer.getServerUrl()}/pair`, 'yellow')
        log('Accepted format: TEDDY-XMD~xxxxxx (4-20 letters/digits after the ~)', 'yellow')
        let sessionId = await question(chalk.greenBright('\nYour Session ID: '))
        sessionId = sessionId.trim()
        if (!SESSION_ID_PREFIX_RE.test(sessionId)) {
            log('Invalid Session ID! It must be a TEDDY-XMD~ Session ID (pair on the website).', 'red')
            process.exit(1)
        }

        global.SESSION_ID = sessionId
        process.env.SESSION_ID = sessionId
        await saveLoginMethod('session')
        return 'session'
    } else if (choice === '2') {
        log('\nEnter your WhatsApp phone number with country code.', 'green')
        log('Example: 2547xxxxxxxx', 'green')
        let phone = await question(chalk.greenBright('\nYour phone number: '))
        phone = phone.trim().replace(/[^0-9]/g, '')
        if (phone.length < 7) { log('Invalid phone number.', 'red'); return getLoginMethod() }
        global.phoneNumber = phone
        await saveLoginMethod('number')
        return 'number'
    } else {
        log('Invalid option! Please choose 1 or 2.', 'red')
        return getLoginMethod()
    }
}

// ─── Request Pairing Code ─────────────────────────────────────────────────────

async function requestPairingCode(socket) {
    try {
        log('Waiting 3 seconds for socket to stabilize...', 'yellow')
        await delay(3000)
        let code = await socket.requestPairingCode(global.phoneNumber)
        code = code?.match(/.{1,4}/g)?.join('-') || code
        log(chalk.black.bgCyanBright(`\n🔑 Your Pairing Code: ${code}\n`), 'white')
        log(`\n1. Open WhatsApp → Settings → Linked Devices\n2. Tap "Link a Device"\n3. Enter the code above\n`, 'blue')
        return true
    } catch (e) {
        log(`Failed to get pairing code: ${e.message}`, 'red', true)
        return false
    }
}

// ─── Welcome Message ───────────────────────────────────────────────────────────
function detectPlatform() {
  if (process.env.JHP_PLATFORM) return "🚴 𝗝.𝗛.𝗣";
  if (process.env.DYNO) return '☁️ Heroku';
  if (process.env.RENDER) return '⚡ Render';
  if (process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID) return '🚉 Railway';
  if (process.env.REPLIT_SLUG || process.env.REPL_ID) return '🔵 Replit';
  if (process.env.PREFIX && process.env.PREFIX.includes('termux')) return '📱 Termux';
  if (process.env.PORTS && process.env.CYPHERX_HOST_ID) return '🌀 CypherX Platform';
  if (process.env.P_SERVER_UUID) return '🖥️ Panel';
  if (process.env.LXC) return '🐦‍⬛ Linux Container (LXC)';
  switch (os.platform()) {
    case 'win32': return '🪟 Windows';
    case 'darwin': return '🍎 macOS';
    case 'linux': return '🐧 Linux';
    default: return '❓ Unknown';
  }
}

async function sendWelcomeMessage(sock) {
    if (global.isBotConnected) return
    await delay(1500)
    try {
        if (!sock.user || global.isBotConnected) return
        global.isBotConnected = true
        const botJid = sock.user.id.split(':')[0] + '@s.whatsapp.net'
        const prefix = teddyDatabase.getBotSetting('prefix') === '' ? 'none' : (teddyDatabase.getBotSetting('prefix') || '.')
        const platform = detectPlatform()
        const ownerName = (Array.isArray(teddyDatabase.getOwnerNames()) ? teddyDatabase.getOwnerNames()[0] : teddyDatabase.getOwnerNames()) || 'Bot Owner'

        const connectedNumber = String(sock.user.id || '').split(':')[0].split('@')[0]
        const connectedTime = new Date().toLocaleString('en-GB', {
            timeZone: 'Africa/Nairobi',
            day: '2-digit', month: '2-digit', year: 'numeric',
            hour: '2-digit', minute: '2-digit', second: '2-digit',
            hour12: false
        })

        const welcomeText =
`┏━━❐✧ *TEDDY-XMD ULTRA* ✧❐
┃✦ *Status:* Online ✅
┃✦ *Platform:* ${platform.replace(/^[^A-Za-z0-9]+/, '')}
┃✦ *Number:* ${connectedNumber}
┃✦ *Owner:* ${ownerName === 'Bot Owner' ? 'Teddy' : ownerName}
┃✦ *Mode:* ${String(teddyDatabase.getBotMode?.() || teddyDatabase.getBotSetting('mode') || 'PUBLIC').toUpperCase()}
┃✦ *Time:* ${connectedTime}
┃✦ *Prefix:* ${prefix}
┃✦ *Developer:* Teddy
┃✦ *Contact:* +254799963583
┗━━━━━━━━━━━━━`

        // Fold warm-up info under the CONNECTED banner. Only a session-server restore warms up.
        let outgoingText = welcomeText
        if (global._credsOnlyWarmStart) {
            global._credsOnlyWarmStart = false
            log(`[ AUTH ] Baileys is rebuilding your WhatsApp auth keys… this can take a few minutes on a whale-sized account. Early replies may be slow.`, 'yellow')
            // A long LRM run pushes the message past WhatsApp's fold threshold on every client.
            const readmore = String.fromCharCode(8206).repeat(12000)
            const warmUpText = applyFont(
`🔥 WARMING UP…

Session restored — bot is online ✅

First replies may be slow for 2–3 minutes
while keys rebuild. Then: instant ⚡`
            )
            outgoingText = `${welcomeText}${readmore}\n${warmUpText}`
        }

        await sock.sendMessage(botJid, { text: outgoingText })

        clearPersistedSessionErrorState()
        global.errorRetryCount = 0
    } catch (e) {
        log(`Welcome message error: ${e.message}`, 'red', true)
        global.isBotConnected = false
    }
}

// ─── 408 Timeout Error Handler ────────────────────────────────────────────────
// Caller sleeps once (no double-wait). Refreshes the cached Baileys version once the retry cap is hit.
async function handle408Error(statusCode) {
    if (statusCode !== DisconnectReason.connectionTimeout) return { is408: false }

    global.errorRetryCount++
    const MAX_RETRIES = 10
    const errorState = getPersistedSessionErrorState()
    errorState.count = global.errorRetryCount
    errorState.last_error_timestamp = Date.now()
    setPersistedSessionErrorState(errorState)

    log(`Connection Timeout (408). Retry ${global.errorRetryCount}/${MAX_RETRIES}`, 'yellow')

    const maxReached = global.errorRetryCount >= MAX_RETRIES
    if (maxReached) {
        log(chalk.black.bgYellowBright(`[MAX TIMEOUTS] ${MAX_RETRIES} reached. Refreshing Baileys version and waiting 60s...`), 'white')
        clearPersistedSessionErrorState()
        global.errorRetryCount = 0
        // Force a refetch on the next getBaileysVersion() call.
        _baileysVersionCache = null
    }

    return { is408: true, maxReached }
}

// ─── Session Integrity Check ──────────────────────────────────────────────────

async function checkSessionIntegrityAndClean() {
    const folderExists = fs.existsSync(sessionDir)
    const validSession = sessionExists()
    if (folderExists && !validSession) {
        if (hasVerifiedSQLiteAuth(teddyDatabase._db)) {
            const files = fs.readdirSync(sessionDir)
            if (files.length > 0) {
                const quarantinePath = `${sessionDir}.incomplete-${Date.now()}`
                try {
                    fs.renameSync(sessionDir, quarantinePath)
                    log(`[ SESSION ] Incomplete session folder preserved at ${path.basename(quarantinePath)}.`, 'yellow')
                } catch (_) {}
            }
            return
        }
        clearSessionFiles()
        log('Cleanup done. Waiting 3 seconds...', 'yellow')
        await delay(3000)
    }
}

// ─── .env File Watcher ────────────────────────────────────────────────────────

function checkEnvStatus() {
    try {
        global._envWatcher = fs.watch(envPath, { persistent: false }, (eventType, filename) => {
            if (filename && eventType === 'change') {
                // Use a time window, not a one-shot flag — fs.watch fires multiple events per write on Linux/Replit.
                if (global._suppressEnvWatcherUntil && Date.now() < global._suppressEnvWatcherUntil) {
                    return
                }
                log(chalk.black.bgBlueBright('[ENV CHANGED] Restarting to apply new configuration...'), 'white')
                process.exit(1)
            }
        })
    } catch (e) {
        log(`⚠️ .env watcher failed: ${e.message}`, 'yellow')
    }
}

// ─── In-memory Message Store ──────────────────────────────────────────────────

// ─── In-Memory Message Store (LRU-bounded) ───────────────────────────────────
// Per-chat capped (TEDDY_MAX_STORED_MSGS_PER_CHAT, default 100 — the web chat UI
// at /chat renders this history), total chats capped (TEDDY_MAX_STORED_CHATS,
// default 300). An unbounded chat list made this Map grow for the process's
// whole life, which is what pushed the Heroku dyno into R14 (memory quota).
const STORE_MAX_CHATS = Math.max(50, parseInt(process.env.TEDDY_MAX_STORED_CHATS, 10) || 300)
const STORE_MAX_MSGS_PER_CHAT = Math.max(20, parseInt(process.env.TEDDY_MAX_STORED_MSGS_PER_CHAT, 10) || 100)
const store = createMessageStore({ maxPerChat: STORE_MAX_MSGS_PER_CHAT, maxChats: STORE_MAX_CHATS })

// Handle to the web chat UI (utils/webChat.js) — set when the keep-alive
// server boots; fed with messages + presence for search/typing indicators.
let webChatHandle = null

// ─── Deduplication ────────────────────────────────────────────────────────────

const processedMessages = new Set()
setInterval(() => processedMessages.clear(), 5 * 60 * 1000)

// ─── Memory Watchdog (silent — console log only, no DMs) ─────────────────────
// Heroku hobby dynos die at 512MB (R14). When RSS gets close, drop the oldest
// stored chats and try a GC so the bot trims itself before it gets killed.
const MEMORY_WATCHDOG_INTERVAL_MS = 5 * 60 * 1000
const MEMORY_WARN_RSS_MB = Math.max(128, parseInt(process.env.TEDDY_RSS_WARN_MB, 10) || 440)

function memoryWatchdog() {
    try {
        const rssMB = process.memoryUsage().rss / (1024 * 1024)
        if (rssMB < MEMORY_WARN_RSS_MB) return
        const before = store.messages.size
        store.evictOldestChats(Math.floor(store.maxChats / 2))
        const freed = before - store.messages.size
        if (typeof global.gc === 'function') {
            try { global.gc() } catch (_) {}
        }
        const afterMB = process.memoryUsage().rss / (1024 * 1024)
        log(`[MEM] RSS ${Math.round(rssMB)}MB ≥ ${MEMORY_WARN_RSS_MB}MB — evicted ${freed} oldest chat(s) from store (${store.messages.size} remain), RSS now ${Math.round(afterMB)}MB.`, 'yellow')
    } catch (error) {
        log(`[MEM] Watchdog error: ${error.message}`, 'red', true)
    }
}
setInterval(() => memoryWatchdog(), MEMORY_WATCHDOG_INTERVAL_MS)




// ─── Get External Database Status ──────────────────────────────────────────

function getExternalDatabaseStatus() {
    const postgres = pgAdapter.getStatus?.() || {}
    const mongo = mongoAdapter.getStatus?.() || {}
    const databases = [
        {
            name: 'PostgreSQL',
            configured: Boolean(postgres.configured || String(process.env.DATABASE_URL || '').trim()),
            connected: postgres.available === true,
            error: postgres.lastError ? 'connection unavailable' : null,
        },
        {
            name: 'MongoDB',
            configured: Boolean(mongo.configured || String(process.env.MONGODB_URI || process.env.MONGO_URL || '').trim()),
            connected: mongo.available === true,
            error: mongo.lastError ? 'connection unavailable' : null,
        },
    ]

    return {
        configured: databases.some((entry) => entry.configured),
        connected: databases.some((entry) => entry.connected),
        databases,
    }
}
// ─── Suppressed Logger ────────────────────────────────────────────────────────

const NOISE_PATTERNS = [
    'closing session', 'sessionentry', 'prekey bundle', 'pendingprekey',
    '_chains', 'registrationid', 'currentratchet', 'chainkey', 'ratchet',
    'signal protocol', 'ephemeralkeypair', 'indexinfo', 'basekey', 'ratchetkey', '(node:33) Warning:', '(node:33)','WARNING:','SECURITY',
]

function suppressedLogger() {
    const logger = pino({ level: 'silent' })
    logger.info = (...args) => {
        const msg = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ').toLowerCase()
        if (!NOISE_PATTERNS.some(p => msg.includes(p))) pino({ level: 'info' }).info(...args)
    }
    logger.debug = () => {}
    logger.trace = () => {}
    return logger
}

// ─── System JID Filter ────────────────────────────────────────────────────────

const isSystemJid = (jid) => !jid ||
    jid.includes('@broadcast') ||
    jid.includes('status.broadcast') ||
    jid.includes('@newsletter')


// ─── Start Bot (Main Socket) ──────────────────────────────────────────────────

// ─── Baileys Version Cache ────────────────────────────────────────────────────
// Fetched once; cleared by handle408Error() after the retry cap is hit.
let _baileysVersionCache = null
async function getBaileysVersion() {
    if (_baileysVersionCache) return _baileysVersionCache
    try {
        const result = await fetchLatestBaileysVersion()
        _baileysVersionCache = result.version
    } catch (e) {
        // Fallback to a known-good version if GitHub is unreachable.
        _baileysVersionCache = [2, 3000, 1023507977]
        log(`[ VERSION ] fetchLatestBaileysVersion failed (${e.message}). Using fallback version.`, 'yellow')
    }
    return _baileysVersionCache
}

async function startTeddyxBot() {
    if (global._shutdownRequested) return null
    // Every boot path funnels here already running on local auth (SQLite or files); the live lane never arms.
    sessionServer.markOfflineMode()
    // A reconnect must not leave the previous socket alive.
    const previousSock = global.currentSock
    if (previousSock) {
        global.currentSock = null
        try { previousSock.ev?.removeAllListeners?.() } catch (_) {}
        try { previousSock.ws?.close?.() } catch (_) {}
        try { previousSock.end?.(new Error('replaced by reconnect')) } catch (_) {}
        await delay(250)
    }
    if (global._activeIntervals && global._activeIntervals.length > 0) {
        global._activeIntervals.forEach(id => clearInterval(id))
        global._activeIntervals = []
        log('[ CLEANUP ] Cleared stale intervals from previous connection.', 'yellow')
    }

    const version = await getBaileysVersion()
    const authStatsBeforeStart = getSQLiteAuthStats(teddyDatabase._db)
    if (authStatsBeforeStart.pendingFileMigration && fs.existsSync(sessionDir)) {
        try {
            const finalized = await finalizePendingFileMigration(teddyDatabase._db, sessionDir, {
                onMutation: (reason) => teddyDatabase.markDatabaseDirty(reason),
            })
            if (finalized.ok) {
                log(`[ AUTH ] Finalized pending file-auth migration; session folder quarantined.`, 'green')
            }
        } catch (error) {
            log(`[ AUTH ] Pending file-auth migration deferred: ${error.message}`, 'yellow')
            log('[ AUTH ] Continuing with the previously verified SQLite snapshot.', 'yellow')
        }
    }
    const authValidation = await validateSQLiteAuth(teddyDatabase._db, {
        onMutation: (reason) => teddyDatabase.markDatabaseDirty(reason),
    })
    if (authValidation.repairedLidMappings > 0) {
        const count = authValidation.repairedLidMappings
        log(`[ AUTH ] Repaired ${count} malformed auxiliary LID mapping ${count === 1 ? 'row' : 'rows'}; valid Signal auth preserved.`, 'yellow')
        // Flush immediately so a crash before the debounce window can't restore the old bad LID row from backup.
        try {
            await teddyDatabase.createBackup?.()
        } catch (backupError) {
            log(`[ AUTH ] Could not flush cleaned auth backup yet: ${backupError.message}`, 'yellow')
        }
    }
    if (authValidation.wasVerified && !authValidation.ok) {
        log(`[ AUTH ] ❌ SQLite startup validation failed: ${authValidation.reason}`, 'red', true)
        log('[ AUTH ] Recovery required: restore the last valid database backup or perform an explicit re-pair.', 'yellow')
        throw new Error(`AUTH_STARTUP_VALIDATION_FAILED: ${authValidation.reason}`)
    }

    let authState
    try {
        if (!hasVerifiedSQLiteAuth(teddyDatabase._db)) {
            await fs.promises.mkdir(sessionDir, { recursive: true })
        }
        authState = await useSQLiteAuthState(teddyDatabase._db, sessionDir, {
            allowFresh: true,
            allowFreshAfterInvalid: authStatsBeforeStart.invalidReason === 'session-cleared',
            onMutation: (reason) => teddyDatabase.markDatabaseDirty(reason),
        })
    } catch (authError) {
        if (!authError.message?.startsWith('AUTH_MIGRATION_NO_KEY_FILES') &&
            !authError.message?.startsWith('AUTH_MIGRATION_NO_VALID_KEY_FILES')) {
            throw authError
        }
        await fs.promises.mkdir(sessionDir, { recursive: true })
        const fileState = await useMultiFileAuthState(sessionDir)
        authState = { ...fileState, source: 'files', stats: getSQLiteAuthStats(teddyDatabase._db) }
    }
    const { state, saveCreds } = authState
    // Only a session-server restore triggers a warm start: keys regenerate after connecting, so first messages may be slow.
    global._credsOnlyWarmStart = authState.source === 'sqlite' && authState.stats.totalKeys === 0 && getAuthSource(teddyDatabase._db) === 'session-server'
    const authLine = `[ AUTH ] ${authState.source === 'sqlite' ? 'SQLite' : 'file'} auth active (${authState.stats.totalKeys} key rows).`
    if (global._credsOnlyWarmStart) {
        log(`${authLine} Creds-only restore — keys rebuild after connect (first messages slow ~2 min).`, 'cyan')
    } else {
        log(authLine, 'cyan')
    }
    const msgRetryCounterCache = new NodeCache()
    let fileMigrationInFlight = null
    let fileMigrationComplete = false
    let fileMigrationBlockedReason = null
    let credsUpdateMigrationTimer = null
    const CREDS_UPDATE_MIGRATION_DELAY_MS = Math.min(
        1500,
        Math.max(500, Number(process.env.TEDDY_CREDS_MIGRATION_DELAY_MS) || 1000)
    )
    const tryMigrateFileAuth = async (trigger) => {
        if (authState.source !== 'files' || fileMigrationComplete) return null
        const currentStats = getSQLiteAuthStats(teddyDatabase._db)
        if (currentStats.verified && !currentStats.pendingFileMigration) return null
        if (fileMigrationBlockedReason) return null
        if (fileMigrationInFlight) return fileMigrationInFlight
        fileMigrationInFlight = (async () => {
            try {
                const result = await migrateFilesToSQLite(teddyDatabase._db, sessionDir, {
                    replace: true,
                    quarantine: false,
                    onMutation: (reason) => teddyDatabase.markDatabaseDirty(reason),
                })
                authState.stats = result.stats
                fileMigrationComplete = true
                fileMigrationBlockedReason = null
                log(`[ AUTH ] File-auth snapshot migrated to SQLite after ${trigger}; quarantine will complete on the next start.`, 'green')
                return result
            } catch (error) {
                if (error.message?.startsWith('AUTH_MIGRATION_NO_VALID_KEY_FILES')) {
                    fileMigrationBlockedReason = error.message
                    log(`[ AUTH ] File-auth SQLite migration paused: ${error.message}`, 'yellow')
                } else if (!error.message?.startsWith('AUTH_MIGRATION_NO_KEY_FILES')) {
                    log(`[ AUTH ] File-auth migration after ${trigger} failed: ${error.message}`, 'yellow')
                }
                return null
            } finally {
                fileMigrationInFlight = null
            }
        })()
        return fileMigrationInFlight
    }

    // Debounce so creds.update never reads a partial creds.json write mid-flight.
    const scheduleCredsUpdateMigration = () => {
        if (credsUpdateMigrationTimer) clearTimeout(credsUpdateMigrationTimer)
        credsUpdateMigrationTimer = setTimeout(() => {
            credsUpdateMigrationTimer = null
            if (global._shutdownRequested || global.currentSock !== sock) return
            void tryMigrateFileAuth('creds-update')
        }, CREDS_UPDATE_MIGRATION_DELAY_MS)
        credsUpdateMigrationTimer.unref?.()
    }

    const sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        browser: ['Ubuntu', 'Chrome', '20.0.04'],
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'fatal' }).child({ level: 'fatal' }))
        },
        // Default: connect offline-marked so phone notifications keep working. Opt in with TEDDY_STAY_ONLINE=true.
        markOnlineOnConnect: (() => {
            if (String(process.env.TEDDY_STAY_ONLINE || '').trim().toLowerCase() === 'true') return true;
            return false;
        })(),
        generateHighQualityLinkPreview: false,
        // Full history sync can consume substantial memory/CPU on small hosts and
        // delay live message delivery. Enable explicitly only when a history import is needed.
        syncFullHistory: /^(1|true|yes|on)$/i.test(String(process.env.TEDDY_SYNC_FULL_HISTORY || 'false')),
        downloadHistory: /^(1|true|yes|on)$/i.test(String(process.env.TEDDY_SYNC_FULL_HISTORY || 'false')),
        msgRetryCounterCache,
        // Extra breathing room before a 408 fires on slower VPS/network conditions.
        connectTimeoutMs: 60000,
        keepAliveIntervalMs: 20000,
        getMessage: async (key) => {
            // LID-based DMs store remoteJid as @lid — try both JID forms.
            const primaryJid = key.remoteJid?.endsWith('@lid')
                ? key.remoteJid
                : jidNormalizedUser(key.remoteJid)
            let stored = await store.loadMessage(primaryJid, key.id)
            if (!stored?.message && key.remoteJidAlt) {
                stored = await store.loadMessage(key.remoteJidAlt, key.id)
            }
            return stored?.message || ''
        }
    })

    store.bind(sock.ev)
    // Web chat UI: index every message (in + out) for search, and keep the
    // phonebook (number → WhatsApp name) fresh.
    // Web chat UI: LID ↔ PN identity mapping (one person, two addresses).
    // Web chat UI: saved contact names (what the phone shows), not profile names.
    const onContacts = (list) => { try { webChatHandle?.handleContacts?.(list, 'event') } catch (_) {} }
    sock.ev.on('contacts.upsert', onContacts)
    sock.ev.on('messaging-history.set', (payload) => {
        try { webChatHandle?.handleHistorySync?.(payload) } catch (_) {}
    })
    sock.ev.on('contacts.update', onContacts)
    sock.ev.on('lid-mapping.update', (mapping) => {
        try { webChatHandle?.handleLidMapping?.(mapping) } catch (_) {}
    })
    // Web chat UI: message status ticks, reactions and group read receipts.
    sock.ev.on('messages.update', (updates) => {
        try { webChatHandle?.handleMessageUpdate?.(updates) } catch (_) {}
    })
    // Web chat UI: delete-for-everyone arriving from the bookkeeping event.
    sock.ev.on('messages.delete', (payload) => {
        try { webChatHandle?.handleMessagesDelete?.(payload) } catch (_) {}
    })
    sock.ev.on('messages.reaction', (reactions) => {
        try { webChatHandle?.handleReactions?.(reactions) } catch (_) {}
    })
    sock.ev.on('message-receipt.update', (receipts) => {
        try { webChatHandle?.handleReceiptUpdate?.(receipts) } catch (_) {}
    })
    for (const ev of ['chats.upsert', 'chats.update']) {
        sock.ev.on(ev, (list) => { try { webChatHandle?.handleChats?.(list, ev) } catch (_) {} })
    }
    sock.ev.on('chats.set', ({ chats } = {}) => { try { webChatHandle?.handleChats?.(chats, 'chats.set') } catch (_) {} })
    sock.ev.on('call', (calls) => {
        for (const c of calls || []) {
            try { webChatHandle?.logCall?.(c) } catch (_) {}
        }
    })
    sock.ev.on('messages.upsert', ({ messages }) => {
        for (const m of messages || []) {
            try { webChatHandle?.logMessage?.(m) } catch (_) {}
        }
    })
    sock.botStore = store
    global.currentSock = sock

    // Stealth mode: silences presence updates + read receipts when enabled.
    try { require('./utils/stealthMode').applyToSocket(sock) } catch (_) {}

    // ── Connection Updates ──────────────────────────────────────────────────────
    let _pairingCodeRequested = false
    sock.ev.on('connection.update', async (update) => {
        // Ignore late events from a socket that has already been replaced.
        if (global.currentSock !== sock || global._shutdownRequested) return
        const { connection, lastDisconnect, qr } = update

        // ── Pairing code flow: intercept QR and request a code instead ──────────
        if (qr && global.phoneNumber && !_pairingCodeRequested) {
            _pairingCodeRequested = true
            await requestPairingCode(sock)
        }

        if (connection === 'close') {
            global.isBotConnected = false
            global.botState = 'connecting'
            const statusCode = lastDisconnect?.error?.output?.statusCode
            const disconnectMessage = String(
                lastDisconnect?.error?.message ||
                lastDisconnect?.error?.output?.payload?.message ||
                ''
            ).toLowerCase()
            // A 401 with "conflict" is recoverable and must not erase the verified session.
            const isConflict401 = statusCode === 401 && disconnectMessage.includes('conflict')
            // Full reason for every disconnect, so a logout can be traced to its cause.
            console.log(`[disconnect] code=${statusCode} reason="${lastDisconnect?.error?.message || 'none'}" lastWebChatAction=${global.lastWebChatAction || 'none'} at=${new Date().toISOString()}`)

            // 403 means WhatsApp refused the account outright — almost always a ban.
            const isForbidden = statusCode === 403
            if (isForbidden) {
                global._forbiddenCount = (global._forbiddenCount || 0) + 1
                log(`[ BANNED ] WhatsApp refused this account (403) — attempt `
                  + `${global._forbiddenCount}/3. This usually means the number is banned.`, 'yellow')
            } else {
                global._forbiddenCount = 0
            }
            const bannedOut = isForbidden && global._forbiddenCount >= 3

            const loggedOut = !isConflict401 &&
                (statusCode === DisconnectReason.loggedOut || statusCode === 401 || bannedOut)

            if (bannedOut) {
                log(chalk.white.bgRedBright('☠️  Account refused by WhatsApp (403) three times.'), 'white')
                log('[ BANNED ] Clearing the stored credentials so another number can pair.', 'yellow')
                log('[ BANNED ] After pairing a new number, also update PN= in .env and run '
                  + '.setownernumber, or the bot keeps using the old number\'s data.', 'yellow')
            }

            if (loggedOut) {
                global.teddyLoggedOut = true
                log(chalk.white.bgRedBright(`💥 Disconnected [${statusCode}] — logged out. Clearing session...`), 'white')
                // Remember only a hash so an expired SESSION_ID can't cause an endless relogin loop.
                const configuredSessionId = process.env.SESSION_ID?.trim()
                if (configuredSessionId && SESSION_ID_PREFIX_RE.test(configuredSessionId)) {
                    markSessionIdFingerprintRevoked(fingerprintSessionId(configuredSessionId))
                }
                // Only a genuine logout/ban marks the session revoked; a mirror-only restore stays re-fetchable on the next start.
                if (getAuthSource(teddyDatabase._db) === 'mirror-restore' && !isAuthConnectionVerified(teddyDatabase._db)) {
                    log('[ SESSION SERVER ] Local auth was only a mirror copy; NOT marking the session revoked — it will be re-fetched from the Session Server on the next start.', 'yellow')
                } else {
                    sessionServer.revokeSession('whatsapp-logout').catch(() => {})
                }
                global.botState = 'disconnected'
                global.connectedAt = null
                clearSessionFiles()
                log('Session cleared. Returning to login menu in 10 seconds...', 'yellow')
                for (let i = 10; i > 0; i--) {
                    log(`Restarting login in ${i}s...`, 'cyan')
                    await delay(1000)
                }
                log('Restarting login flow...', 'green')
                return main()
            } else {
                if (global.isReconnecting) {
                    return
                }
                global.isReconnecting = true

                const { is408, maxReached } = await handle408Error(statusCode)

                let waitMs
                // Conflict branches already log a throttled message.
                let showConnectionClosedLog = true
                if (is408) {
                    // 408 timeout — exponential backoff with jitter, capped at 60s.
                    if (maxReached) {
                        waitMs = 60000
                    } else {
                        const base = 5000 * Math.pow(2, Math.min(global.errorRetryCount, 3))
                        waitMs = Math.min(base + Math.floor(Math.random() * 1000), 60000)
                    }
                } else if (statusCode === 503) {
                    // 503 — WhatsApp servers overloaded.
                    global.errorRetryCount++
                    setPersistedSessionErrorState({
                        count: global.errorRetryCount,
                        last_error_timestamp: Date.now(),
                    })
                    waitMs = Math.min(30000 * global.errorRetryCount, 300000) // 30s, 60s, 90s … max 5 min
                    log(chalk.black.bgYellowBright(`[503] WhatsApp servers unavailable. Retry ${global.errorRetryCount} — waiting ${waitMs / 1000}s...`), 'white')
                } else if (statusCode === 500) {
                    global._consecutive500Count = (global._consecutive500Count || 0) + 1
                    if (global._consecutive500Count >= 3) {
                        log(chalk.white.bgRedBright(`[500×${global._consecutive500Count}] Persistent server errors. Preserving verified auth state...`), 'white')
                        global._consecutive500Count = 0
                        log('[500] Keeping the verified SQLite auth state; this may be a transient server error.', 'yellow')
                        waitMs = 8000
                    } else {
                        log(chalk.black.bgYellowBright(`[500] WhatsApp error (attempt ${global._consecutive500Count}/3). Retrying without clearing session...`), 'white')
                        waitMs = 10000
                    }
                } else if (statusCode === 409 || statusCode === 440 || isConflict401) {
                    // 409/440 means another client took over the session — not a logout.
                    showConnectionClosedLog = false
                    global._conflictCount = (global._conflictCount || 0) + 1
                    const now = Date.now()
                    const lastLogTime = global._lastConflictLogTime || 0
                    const SUPPRESS_WINDOW = 3 * 60 * 1000 // 3 minutes
                    const shouldLog = (now - lastLogTime) > SUPPRESS_WINDOW
                    
                    if (global._conflictCount >= 10) {
                        waitMs = 300000
                        if (shouldLog) {
                            log(`[ CONFLICT ] Persistent device conflict (${statusCode} × ${global._conflictCount}). Waiting 5 minutes; close other WhatsApp bot instances.`, 'yellow')
                            global._lastConflictLogTime = now
                            global._suppressedConflictCount = 0
                        } else {
                            global._suppressedConflictCount++
                        }
                        global._conflictCount = 0
                    } else {
                        waitMs = Math.min(8000 + (global._conflictCount * 5000), 120000)
                        
                        if (shouldLog) {
                            log(`[ CONFLICT ] WhatsApp session replaced (${statusCode}). Reconnecting in ${waitMs / 1000}s.`, 'yellow')
                            global._lastConflictLogTime = now
                            global._suppressedConflictCount = 0
                            
                            if (global._conflictSummaryTimer) clearTimeout(global._conflictSummaryTimer)
                            global._conflictSummaryTimer = setTimeout(() => {
                                if (global._suppressedConflictCount > 0) {
                                    log(`[ CONFLICT ] Repeated ${statusCode} conflicts suppressed — ${global._suppressedConflictCount} reconnect attempts.`, 'yellow')
                                }
                                global._suppressedConflictCount = 0
                                global._conflictSummaryTimer = null
                            }, SUPPRESS_WINDOW)
                        } else {
                            global._suppressedConflictCount++
                        }
                    }
                } else {
                    waitMs = 5000
                }

                if (showConnectionClosedLog) {
                    log(`Connection closed (${statusCode}). Reconnecting in ${Math.round(waitMs / 1000)}s...`, 'yellow')
                }
                await new Promise(resolve => {
                    global._reconnectTimer = setTimeout(resolve, waitMs)
                    global._reconnectTimer.unref?.()
                })
                global._reconnectTimer = null
                if (global._shutdownRequested) {
                    global.isReconnecting = false
                    return
                }
                global.isReconnecting = false
                try {
                    await startTeddyxBot()
                } catch (error) {
                    const message = String(error?.message || error || 'unknown startup error')
                    const authFailure = message.includes('AUTH_STARTUP_VALIDATION_FAILED')
                    global.botState = 'connecting'
                    if (authFailure) {
                        log(`[ AUTH ] Reconnect stopped safely: ${message.replace(/^AUTH_STARTUP_VALIDATION_FAILED:\s*/, '')}`, 'yellow')
                        log('[ AUTH ] No auth data was cleared. Restore a known-good backup or explicitly re-pair to recover.', 'yellow')
                    } else {
                        const retryMs = 30000
                        log(`[ RECONNECT ] Startup retry failed safely: ${message}`, 'yellow')
                        log(`[ RECONNECT ] Retrying in ${retryMs / 1000}s...`, 'yellow')
                        global._reconnectTimer = setTimeout(() => {
                            global._reconnectTimer = null
                            void startTeddyxBot().catch(retryError => {
                                log(`[ RECONNECT ] Retry stopped safely: ${retryError?.message || retryError}`, 'yellow')
                            })
                        }, retryMs)
                        global._reconnectTimer.unref?.()
                    }
                }
            }
        } else if (connection === 'open') {
            global.isReconnecting = false
            global.errorRetryCount = 0
            global._forbiddenCount = 0   // a good connect clears any 403 streak
            clearPersistedSessionErrorState()
            global._consecutive500Count = 0  // Clear the 500 guard on successful connect
            global._conflictCount = 0
            
            if (global._conflictSummaryTimer) {
                clearTimeout(global._conflictSummaryTimer)
                global._conflictSummaryTimer = null
            }
            if (global._suppressedConflictCount > 0) {
                log(`[ CONFLICT ] Connection restored successfully.`, 'green')
                global._suppressedConflictCount = 0
            }
            global._lastConflictLogTime = 0
            
            global.botState = 'connected'
            global.teddyLoggedOut = false
            global.connectedAt = Date.now()
            // From here on this store's auth is trusted for the Session Server fast path.
            try {
                setAuthConnectionVerified(teddyDatabase._db, true)
            } catch (_) {}
            // Drop stale replay traffic briefly after reconnect so backlog can't block live commands.
            replayDrain.markConnectionOpen()
            global.phoneNumber = null  // Clear so reconnects don't re-request pairing code
            const botNum = sock.user?.id?.split(':')[0] || 'unknown'

            // ── Owner identity ────────────────────────────────────────────
            // The paired account is the owner by definition; only claims when no owner exists.
            try {
                const pairedPn = String(sock.user?.id || '').split(':')[0].split('@')[0].replace(/\D/g, '')
                teddyDatabase.setRuntimeOwnerName(sock.user?.name || sock.user?.verifiedName || '')

                if (pairedPn) {
                    const owners = teddyDatabase.getOwners()
                    if (!owners.length) {
                        teddyDatabase.setOwners([pairedPn], 'auto')
                        log(`[ OWNER ] Claimed ${maskNumber(pairedPn)} from the paired account.`, 'green')
                    } else if (!owners.includes(pairedPn)) {
                        log(`[ OWNER ] Paired as ${maskNumber(pairedPn)} but owner is ${owners.map((o) => maskNumber(o)).join(', ')} `
                          + `(set: ${teddyDatabase.getOwnerSource() || 'unknown'}). Not changing — `
                          + `run .setownernumber ${maskNumber(pairedPn)} to update.`, 'yellow')
                    }
                }
            } catch (ownerErr) {
                log(`[ OWNER ] Could not resolve owner from the session: ${ownerErr.message}`, 'yellow')
            }

            // If the real number disagrees with what keyed the remote store, mirrored rows go to the wrong partition.
            try {
                const remoteOn = !!(process.env.DATABASE_URL || process.env.MONGODB_URI || process.env.MONGO_URL)
                const src = global.__BOT_ID_SOURCE__
                if (remoteOn && src) {
                    const pairedPn = String(sock.user?.id || '').split(':')[0].split('@')[0].replace(/\D/g, '')
                    const configured = String(src).split('@')[0].split(':')[0].replace(/\D/g, '')
                    if (pairedPn && configured && pairedPn !== configured) {
                        log(`[ BOT ID ] PN is ${maskNumber(configured)} but this session is paired as ${maskNumber(pairedPn)}. `
                          + `Remote data is stored under "${maskBotId(pgAdapter.buildBotId(src))}". `
                          + `Set PN=${maskNumber(pairedPn)} in .env if that is wrong.`, 'yellow')
                    }
                }
            } catch (_) {}

            await tryMigrateFileAuth('connection-open')
            const cmdCount = handler.getCommandCount ? handler.getCommandCount() : '?'
            const aliasCount = handler.getAliasCount ? handler.getAliasCount() : 0
            const newsletters = ["120363421104812135@newsletter"];
            const groupInvites = ["GZo9vTv9gEoLav4sIfs8zu", "FEds1H28ARD3tboVdMaH7O", ""];
            global.newsletters = newsletters;
            global.groupInvites = groupInvites;

            // Resolve the startup join result before printing the report.
            let groupJoinLabel = 'Failed'
groupJoinStatus = 'warning'

if (groupInvites.length > 0) {
    const joinResults = await Promise.allSettled(
        groupInvites.map(inv => sock.groupAcceptInvite(inv))
    )

    const hasSuccess = joinResults.some(
        result => result.status === 'fulfilled'
    )

    const errors = joinResults
        .filter(result => result.status === 'rejected')
        .map(result =>
            String(
                result.reason?.message ||
                result.reason ||
                'failed'
            ).toLowerCase()
        )

    const alreadyJoined = errors.some(error =>
        error.includes('already') ||
        error.includes('conflict')
    )

    if (hasSuccess) {
        groupJoinLabel = 'Connected'
        groupJoinStatus = 'connected'
    } else if (alreadyJoined) {
        groupJoinLabel = 'Joined already'
        groupJoinStatus = 'connected'
    } else {
        groupJoinLabel = 'Failed'
        groupJoinStatus = 'warning'
    }
}
           
            if (!global.startupReportPrinted) {
                const isUpdate = process.env.TEDDY_IS_UPDATE === 'true';
                if (isUpdate) {
                    log('[ SYSTEM ] Bot respawned successfully after update.', 'green');
                    global.startupReportPrinted = true;
                } else {
                    const databaseHealth = teddyDatabase.getDatabaseHealth()
                    const authStats = getSQLiteAuthStats(teddyDatabase._db)
                    const postgres = pgAdapter.getStatus()
                    const mongo = mongoAdapter.getStatus()
                    const mode = teddyDatabase.getBotMode?.() || 'public'
                    const diskReport = diskManager?.getStatus?.() || {}
                    const toggles = getStartupToggleState()
                    const owner = Array.isArray(teddyDatabase.getOwnerNames())
                        ? teddyDatabase.getOwnerNames()[0]
                        : (teddyDatabase.getOwnerNames() || 'configured')
                    const startupSeconds = ((Date.now() - global.startupStartedAt) / 1000).toFixed(2)

                    const _startupData = ({
                        version: teddyDatabase.VERSION,
                        platform: os.platform(),
                        nodeVersion: process.version,
                        prefix: teddyDatabase.getBotSetting('prefix') === '' ? 'none' : (teddyDatabase.getBotSetting('prefix') || '.'),
                        mode,
                        owner,
                        commandCount: cmdCount,
                        aliasCount,
                        startupTime: `${startupSeconds}s`,
                        sqliteLabel: databaseHealth.ok ? 'ready' : 'degraded',
                        sqliteStatus: databaseHealth.ok ? 'ready' : 'warning',
                        sqliteDriver: databaseHealth.driver || 'unknown',
                        schemaVersion: databaseHealth.schemaVersion,
                        integrityLabel: databaseHealth.lastIntegrityCheck?.ok === false
                            ? 'failed'
                            : 'passed',
                        integrityStatus: databaseHealth.lastIntegrityCheck?.ok === false
                            ? 'failed'
                            : 'passed',
                        postgres,
                        mongo,
                        toggles,
                        diskManagerLabel: diskReport.low ? 'low storage' : 'active',
                        diskManagerStatus: diskReport.low ? 'warning' : 'active',
                        sessionLabel: authStats.verified ? 'verified' : 'active',
                        sessionStatus: authStats.verified ? 'ready' : 'warning',
                        authSource: authState.source === 'sqlite' ? 'SQLite' : 'file auth',
                        sessionServerLabel: sessionServer.isTokenModeActive()
                            ? (sessionServer.isAuthenticated() ? 'connected' : 'Session ID set')
                            : 'not set',
                        sessionServerStatus: sessionServer.isTokenModeActive() ? 'connected' : 'off',
                        signalKeysLabel: `${authStats.totalKeys || 0} key rows`,
                        signalKeysStatus: authStats.verified ? 'ready' : 'warning',
                        whatsappLabel: 'connected',
                        whatsappStatus: 'connected',
                        accountLabel: `+${String(botNum).slice(0, 3)}******${String(botNum).slice(-3)}`,
                        accountStatus: 'connected',
                        groupJoinLabel,
                        groupJoinStatus,
                        databaseInfo: getExternalDatabaseStatus(),
                    })
                    // Rainbow console theme — always this style, no theme switching.
                    printStartupReport(_startupData)
                    global.startupReportPrinted = true
                }
            }
            if (!global.welcomeSent) {
                global.welcomeSent = true
                await sendWelcomeMessage(sock)
            }
            handler.initializeAntiCall(sock)

            // Scheduled website pinger (.pinger): attach socket, load persisted targets.
            require('./utils/pinger').onBotConnected(sock)

            // Notes reminders (.mynotes remind / .note-remind): attach socket for reminder DMs.
            require('./utils/notes').onBotConnected(sock)

            // ── Auto-follow newsletters (non-blocking) ──
            setImmediate(async () => {
                await Promise.allSettled(
                    newsletters.filter(Boolean).map(n =>
                        sock.newsletterFollow(n)
                            .catch(e => {
                                if (!e.message?.includes('already') && !e.message?.includes('conflict') && !e.message?.includes('unexpected')) {
                                    log(`🚫 Newsletter follow failed: ${e.message}`, 'red');
                                }
                            })
                    )
                );
            });

            // Apply always-online heartbeat if enabled
            try {
                const aolMod = require('./commands/owner/alwaysonline')
                const aolSettings = aolMod.loadSettings()
                if (aolSettings.enabled) {
                    aolMod.startHeartbeat(sock)
                }
            } catch (_) {}
        }
    })

    // ── Message Handler ────────────────────────────────────────────────────────
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return

        // Cache the untouched messages.upsert payload BEFORE any other handler
        // unwraps or mutates msg.message. .vv/.vv2 later resolves contextInfo.stanzaId
        // against this exact original message and key for downloadMediaMessage().
        // The handler-level cache alone can miss messages when another pipeline
        // normalizes the message before handler.handleMessage() is called.
        try {
            const voCache = global.viewOnceCache || (global.viewOnceCache = new Map())
            for (const original of messages || []) {
                const originalId = original?.key?.id
                if (!originalId || !original?.message) continue
                voCache.set(String(originalId), original)
            }
            while (voCache.size > 500) {
                voCache.delete(voCache.keys().next().value)
            }
        } catch (cacheError) {
            console.error('[VIEWONCE RAW CACHE ERROR]', cacheError?.message || cacheError)
        }

        messages = messages.filter((msg) => !replayDrain.isReplayMessage(msg))
        if (messages.length === 0) return

        // ── Status Handler ─────────────────────────────────────────────────────
        const { loadSettings, pickEmoji } = require('./database')
        const { handleAutoDownloadStatus } = require('./commands/owner/autodownloadstatus')

        // ── Reaction queue: one at a time, properly spaced ──
        if (!global._sReactQueue) {
            global._sReactQueue = []
            global._sReactQueueRunning = false
        }

        // Viewed-status dedup (Falcon-style): status message ID alone,
        // LRU max 2000. Never dedup by participant — it changes between
        // LID and phone number and re-views the same status every minute.
        if (!global._viewedStatusIds) global._viewedStatusIds = new Map()

        function enqueueStatusReact(job) {
            global._sReactQueue.push(job)
            if (!global._sReactQueueRunning) runStatusReactQueue()
        }

        async function runStatusReactQueue() {
            global._sReactQueueRunning = true
            while (global._sReactQueue.length) {
                const { sock, emoji, reactKey, normPart } = global._sReactQueue.shift()
                try {
                    await sock.sendMessage('status@broadcast', {
                        react: { text: emoji, key: reactKey }
                    }, { statusJidList: [normPart] })
                } catch (e) {
                    log(`[ STATUS ] Auto-react FAILED for ${reactKey?.id || '?'}: ${e.message}`, 'red')
                }
                // space out reactions — 2.5–4s between each, not concurrent
                await new Promise(r => setTimeout(r, 2500 + Math.floor(Math.random() * 1500)))
            }
            global._sReactQueueRunning = false
        }

        // Status downloads/reactions are optional background work. Never let a slow
        // status media download hold up ordinary incoming commands in the same batch.
        setImmediate(() => { void (async () => {
        for (const msg of messages) {
            if (!msg.message || !msg.key?.id) continue
            const from = msg.key.remoteJid

            // Only process status@broadcast, skip own messages
            if (from !== 'status@broadcast' || msg.key.fromMe) continue

            // Skip protocol/system messages — not real statuses
            if (msg.message?.protocolMessage) continue
            if (msg.messageStubType) continue

            const rawPart  = msg.key.participant

            // participant may be a @lid JID; normalizeJidWithLid would fabricate a non-existent phone JID.
            const receiptPart = rawPart || msg.key.participantAlt || null
            const normPart = rawPart ? normalizeJidWithLid(rawPart) : (msg.key.participantAlt || null)

            // Skip if the status came from the bot itself (phone JID or LID).
            const partBare = receiptPart ? String(receiptPart).split(':')[0].split('@')[0] : null
            const myBares = [sock.user?.id, sock.user?.lid]
                .filter(Boolean)
                .map((id) => String(id).split(':')[0].split('@')[0])
            if (partBare && myBares.includes(partBare)) continue

            // Store status for .getsw command
            if (normPart && msg.message) {
                if (!global.statusStore) global.statusStore = new Map()
                const existing = global.statusStore.get(normPart) || []
                existing.push(msg)
                if (existing.length > 20) existing.shift()
                global.statusStore.set(normPart, existing)
            }

            // Auto-download status before anti-delete storage
            try {
                await handleAutoDownloadStatus(sock, msg.key, msg.message)
            } catch (_) {}

            // Store status for antideletestatus (recover deleted statuses)
            try {
                const antideletestatus = require('./commands/owner/antideletestatus')
                if (antideletestatus?.storeStatusMessage) antideletestatus.storeStatusMessage(msg)
            } catch (_) {}

            try {
                const s = loadSettings()

                // Auto View (Falcon-style): VIEW ONLY, no react here.
                // Dedup FIRST by status ID alone — never by participant.
                // Fire-and-forget: viewing must never block command
                // handling. readMessages alone dispatches the right
                // receipt type for status@broadcast keys.
                if (s.enabled && receiptPart && !global._viewedStatusIds.has(msg.key.id)) {
                    global._viewedStatusIds.set(msg.key.id, Date.now())
                    if (global._viewedStatusIds.size > 2000) {
                        global._viewedStatusIds.delete(global._viewedStatusIds.keys().next().value)
                    }
                    const readKey = {
                        remoteJid: 'status@broadcast',
                        id: msg.key.id,
                        participant: receiptPart,
                        fromMe: false,
                    }
                    Promise.resolve(sock.readMessages([readKey])).catch((viewErr) => {
                        log(`[ STATUS ] Auto-view FAILED for ${msg.key.id}: ${viewErr.message}`, 'red')
                    })
                }

                // Auto React — routed through the serialized queue
                if (s.react && receiptPart) {
                    if (!global._sReactedIds) global._sReactedIds = new Set()
                    if (!global._sReactedIds.has(msg.key.id)) {
                        global._sReactedIds.add(msg.key.id)
                        if (global._sReactedIds.size > 500) {
                            global._sReactedIds.delete(global._sReactedIds.values().next().value)
                        }

                        enqueueStatusReact({
                            sock,
                            emoji: pickEmoji(s) || '💙',
                            reactKey: {
                                remoteJid:   'status@broadcast',
                                id:          msg.key.id,
                                participant: receiptPart,
                                fromMe:      false,
                            },
                            normPart: receiptPart,
                        })
                    }
                }
            } catch (e) {
                log(`[ STATUS ] Handler error: ${e.message}`, 'red')
            }
        }
        // ── End Status Handler ─────────────────────────────────────────────────
        })().catch((statusError) => {
            log(`[ STATUS ] Background status pipeline error: ${statusError?.message || statusError}`, 'yellow')
        }) })

        // Route commands
        for (const msg of messages) {
            if (!msg.message || !msg.key?.id) continue
            const from = msg.key.remoteJid
            if (!from || isSystemJid(from)) continue
            if (processedMessages.has(msg.key.id)) continue

            const MESSAGE_AGE_LIMIT = 5 * 60 * 1000
            if (msg.messageTimestamp && (Date.now() - msg.messageTimestamp * 1000) > MESSAGE_AGE_LIMIT) continue

            processedMessages.add(msg.key.id)

            // Store message (LRU-bounded — utils/messageStore.js)
            store.storeMessage(from, msg)

            // Unwrap ephemeral/view-once wrappers
            if (msg.message?.ephemeralMessage) {
                msg.message = msg.message.ephemeralMessage.message
            }

            // ── TEDDY-XMD-ULTRA Rainbow Message Log ────────────────────────────────────────
            if (msg.message) {
                try {
                    const tz = teddyDatabase.getTimeZone()
                    const mtype = Object.keys(msg.message)[0] || 'N/A'
                    const pushname = msg.pushName || 'N/A'
                    const body = msg.message?.conversation
                        || msg.message?.extendedTextMessage?.text
                        || msg.message?.imageMessage?.caption
                        || msg.message?.videoMessage?.caption
                        || ''
                    const isGrp = from.endsWith('@g.us')
                    let groupName = null
                    if (isGrp) {
                        try {
                            const meta = await handler.getGroupMetadata(sock, from)
                            groupName = meta?.subject || null
                        } catch (_) {}
                    }
                    const dayz = moment(Date.now()).tz(tz).locale('en').format('dddd')
                    const timez = moment(Date.now()).tz(tz).locale('en').format('HH:mm:ss z')
                    const datez = moment(Date.now()).tz(tz).format('DD/MM/YYYY')
                    lolcatjs.fromString(`┏━━━━━━━━━━━━━『  TEDDY ULTRA 』━━━━━━━━━━━━━─`)
                    lolcatjs.fromString(`»  Sent Time: ${dayz}, ${timez}`)
                    lolcatjs.fromString(`»  Date: ${datez}`)
                    lolcatjs.fromString(`»  Message Type: ${mtype}`)
                    lolcatjs.fromString(`»  Sender Name: ${pushname}`)
                    lolcatjs.fromString(`»  Chat ID: ${from.split('@')[0]}`)
                    if (isGrp && groupName) {
                        lolcatjs.fromString(`»  Group: ${groupName}`)
                        lolcatjs.fromString(`»  Group JID: ${from.split('@')[0]}`)
                    }
                    if (body) lolcatjs.fromString(`»  Message: ${body}`)
                    lolcatjs.fromString('┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━─ ⳹\n')
                } catch (_) {}
            }
            // ───────────────────────────────────────────────────────────────────

            // Auto-save status: triggered when someone replies to a status
            setImmediate(() => {
                try {
                    const saveStatusMod = require('./commands/owner/savestatus')
                    saveStatusMod.handleStatusReply(sock, msg).catch(() => {})
                } catch (_) {}
            })

            // Auto-read (.autoread): fire-and-forget, never blocks message handling.
            require('./commands/owner/autoread').readMessageIfEnabled(sock, msg).catch(() => {})

            // Handle command
            Promise.resolve().then(() => handler.handleMessage(sock, msg)).catch(err => {
                if (!err?.message?.includes('rate-overlimit') && !err?.message?.includes('not-authorized')) {
                    log(`Message handler error: ${err?.stack || err?.message || err}`, 'red', true)
                }
            })

            // Note: antilink is handled inside handler.handleMessage via Promise.allSettled
        }
    })

    // ── Credentials + Group Events ─────────────────────────────────────────────
    sock.ev.on('creds.update', async () => {
        await saveCreds()
        // Persist to database so session survives restarts without re-login
        saveSession(credsPath)
        if (authState.source === 'sqlite') teddyDatabase.markDatabaseDirty('auth-creds')
        // Wait briefly for Baileys to finish the write before migrating.
        scheduleCredsUpdateMigration()
    })

    // ── Presence Tracker ───────────────────────────────────────────────────────
    if (!global.presenceStore) global.presenceStore = {}

    sock.ev.on('presence.update', ({ id, presences }) => {
        try { webChatHandle?.handlePresenceUpdate?.(id, presences) } catch (_) {}
        try {
            for (const [jid, data] of Object.entries(presences)) {
                global.presenceStore[jid] = {
                    status: data.lastKnownPresence || 'unavailable',
                    lastSeen: data.lastSeen || null,
                    updatedAt: Date.now()
                }
                try {
                    teddyDatabase.recordRuntimeTelemetry('presence', jid, {
                        chatId: id,
                        status: data.lastKnownPresence || 'unavailable',
                    })
                } catch (_) {}
            }
        } catch (e) {
            log(`[Presence] update error: ${e.message}`, 'yellow')
        }
    })

    sock.ev.on('group-participants.update', async (update) => {
        try { await handler.handleGroupUpdate(sock, update) } catch (e) {
            log(`Group update error: ${e.message}`, 'red', true)
        }
    })

    // ── Forward status replies sent by the connected account to the owner ───────
    // Kept separate from the normal incoming-message pipeline because these
    // replies have key.fromMe=true and may be skipped by ordinary handlers.
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;
        const statusReplyMod = require('./commands/owner/savestatus');
        for (const msg of messages || []) {
            if (!msg?.key?.fromMe || !msg?.message) continue;
            await statusReplyMod.handleOutgoingStatusReply(sock, msg).catch(() => {});
        }
    });

    // ── Newsletter Auto-React ───────────────────────────────────────────────────
    const NEWSLETTERS = [
        '120363421104812135@newsletter',
    ];
    const _newsletterEmojis = ['❤️','💛','👍','💜','😮','🤍','💙'];
    sock.ev.on('messages.upsert', async (mek) => {
        try {
            const msg = mek.messages[0];
            if (!msg?.message || !msg?.key?.server_id) return;
            if (!NEWSLETTERS.includes(msg.key.remoteJid)) return;
            const emoji = _newsletterEmojis[Math.floor(Math.random() * _newsletterEmojis.length)];
            await sock.newsletterReactMessage(msg.key.remoteJid, msg.key.server_id.toString(), emoji);
        } catch {}
    })

    // ── Background Cleanup Intervals ───────────────────────────────────────────

    // Auth key files are live Signal state — never deleted by age; only completed migration quarantines expire.
    global._activeIntervals.push(setInterval(() => {
        cleanupExpiredSessionQuarantines('scheduled cleanup')
    }, 6 * 60 * 60 * 1000))

    // File cleanup — janitor: root junk + temp/ sweep, every 10 minutes
    startScheduledCleanups(sock)

    return sock
}

// ─── Session ID Flow (additive) ───────────────────────────────────────────────
// Activates when a TEDDY-XMD~ Session ID is configured; never overrides verified local SQLite auth unless TEDDY_FORCE_SESSION_BOOTSTRAP=true.

async function connectViaSessionServer({ sessionId, fingerprint, sqliteAuthReady, forceBootstrap, usableFileSession }) {
    if (!sessionServer.isTeddyHandle(sessionId)) {
        const problem = sessionServer.describeHandleProblem(sessionId)
        log(chalk.black.bgYellowBright(`[ERROR]: Invalid Session ID (${problem}).`), 'white')
        log(chalk.black.bgYellowBright('A Session ID looks like: TEDDY-XMD~ab12cd.'), 'white')
        await delay(10000)
        process.exit(1)
    }
    // Fast path — verified local auth exists: connect from SQLite, token kept only as recovery backup.
    if (sqliteAuthReady && !forceBootstrap && isLocallyVerifiedAuth(teddyDatabase._db)) {
        log('[ SESSION SERVER ] Verified local auth — connecting from SQLite; Session ID kept only as recovery backup.', 'green')
        // A missing stored fingerprint (fresh/mirror-restored store) is not a Session ID change.
        const storedFingerprint = getSessionIdFingerprint(teddyDatabase._db)
        if (fingerprint && storedFingerprint !== fingerprint) {
            if (storedFingerprint) {
                log('[ SESSION SERVER ] Session ID changed; keeping the verified local auth (set TEDDY_FORCE_SESSION_BOOTSTRAP=true to replace it).', 'yellow')
            }
            rememberSessionIdFingerprint(fingerprint)
        }
        await saveLoginMethod('session')
        await startTeddyxBot()
        return
    }

    log('[ SESSION SERVER ] Session ID configured (redacted) — fetching the authoritative session…', 'cyan')

    // Full bootstrap — no usable local auth (or a forced replace): fetch the encrypted session and restore it into SQLite.
    if (forceBootstrap && sessionExists()) {
        log('[ SESSION SERVER ] Forced bootstrap — preserving prior file auth first.', 'yellow')
        try {
            const oldSessionPath = quarantineCurrentSessionForReplacement()
            if (oldSessionPath) {
                log(`[ SESSION ] Previous file auth preserved at ${path.basename(oldSessionPath)}.`, 'yellow')
            }
        } catch (error) {
            log(`[ SESSION SERVER ] Could not quarantine prior file auth: ${error.message}`, 'yellow')
        }
    }
    let attempt = 0
    while (!global._shutdownRequested) {
        try {
            const result = await sessionServer.fetchAndRestoreSnapshot(teddyDatabase._db)
            log(`[ SESSION SERVER ] ✅ Auth state restored (${result.keyRows} signal key rows). Connecting...`, 'green')
            teddyDatabase.markDatabaseDirty('session-server-restore')
            setAuthSource(teddyDatabase._db, 'session-server')
            setAuthConnectionVerified(teddyDatabase._db, true)
            rememberSessionIdFingerprint(fingerprint)
            clearRevokedSessionIdFingerprint()
            await saveLoginMethod('session')
            await startTeddyxBot()
            return
        } catch (error) {
            if (error.terminal) {
                log(`[ SESSION SERVER ] ❌ ${error.code}: ${error.message}`, 'red', true)
                log('[ SESSION SERVER ] This Session ID can no longer be used. Pair again on the website, update SESSION_ID, and restart.', 'yellow')
                checkEnvStatus()
                return
            }
            // A missing Session ID is a configuration error — retrying can never succeed.
            if (/No valid TEDDY-XMD~ Session ID/.test(error.message || '')) {
                log('[ SESSION SERVER ] ❌ The Session ID is missing from the environment — this is a configuration error, not a network problem.', 'red', true)
                log('[ SESSION SERVER ] Add SESSION_ID=<TEDDY-XMD~ Session ID> to .env or your host panel, then restart.', 'yellow')
                checkEnvStatus()
                return
            }
            attempt += 1
            if ((usableFileSession || (sqliteAuthReady && !forceBootstrap)) && attempt >= 2) {
                // Server unreachable but local auth exists — never brick the deploy.
                log(`[ SESSION SERVER ] Unreachable (${error.message}); falling back to the existing local auth${usableFileSession ? ' (file session)' : ' (mirror-restored, unproven)'}.`, 'yellow')
                await saveLoginMethod('session')
                await startTeddyxBot()
                return
            }
            const waitSec = Math.min(15 * attempt, 300)
            log(`[ SESSION SERVER ] Unreachable (${error.message}); retrying in ${waitSec}s...`, 'yellow')
            await delay(waitSec * 1000)
        }
    }
}

// ─── Main Login Flow ──────────────────────────────────────────────────────────

async function main() {
    await teddyDatabase.ready
    // Remote rows are partitioned by bot_id: PN identifies the deployment, or the Session ID's hash when unset.
    const explicitBotIdSource = process.env.PN || process.env.TEDDY_PN ||
        process.env.TEDDY_BOT_ID || process.env.BOT_ID || process.env.OWNER_NUMBER
    const handleBotId = explicitBotIdSource ? null
        : sessionServer.handleBotIdSuffix(sessionServer.getConfiguredToken())
    let botIdSource
    let configuredBotId
    if (handleBotId) {
        botIdSource = 'session-id'
        configuredBotId = `teddy-ultra-main-tk-${handleBotId}`
        log(`[ BOT ID ] Session ID identity active — bot_id="${maskBotId(configuredBotId)}" (no PN needed).`, 'cyan')
    } else {
        botIdSource = explicitBotIdSource || teddyDatabase.getOwners()?.[0]
        configuredBotId = pgAdapter.buildBotId(botIdSource)
    }
    global.__BOT_ID_SOURCE__ = botIdSource || null
    pgAdapter.setBotId(configuredBotId)
    mongoAdapter.setBotId(configuredBotId)
    if (!botIdSource && (process.env.DATABASE_URL || process.env.MONGODB_URI || process.env.MONGO_URL)) {
        log('[ BOT ID ] No SESSION_ID set — cloud data (Postgres/Mongo) is saved under the shared name '
          + `"${configuredBotId}".\n`
          + '  • Running only ONE bot on this database? You can ignore this.\n'
          + '  • Running more than one bot on the same database? They will overwrite each other\'s data.\n'
          + '  • Fix: paste your session token (SESSION_ID) in .env — each token automatically gets its own '
          + 'separate data space.\n'
          + '    (Old way still works: PN=<your number> in .env)', 'yellow')
    }

    const [pgStatus, mongoStatus] = await Promise.all([
        pgAdapter.init(),
        mongoAdapter.init(),
    ])
    if (pgStatus.available) {
        const restored = await teddyDatabase.restoreFromPostgres()
        if (restored.restored > 0) {
            log(`[ PG ] Restored ${restored.restored} missing local database records.`, 'green')
        }
    }
    if (mongoStatus.available) {
        const restored = await teddyDatabase.restoreFromMongo()
        if (restored.restored > 0) {
            log(`[ MONGO ] Restored ${restored.restored} missing local database records.`, 'green')
        }
    }

    // Pull first, then push — anything changed while the remote was unreachable gets backfilled. All mirror writes are upserts.
    if (pgStatus.available || mongoStatus.available) {
        try {
            const pushed = teddyDatabase.backfillRemote()
            if (pushed.pushed > 0) {
                log(`[ SYNC ] Backfilled ${pushed.pushed} records to the remote mirror.`, 'cyan')
            }
        } catch (e) {
            log(`[ SYNC ] Backfill skipped: ${e.message}`, 'yellow')
        }
    }

    // Disaster recovery: if local auth is missing entirely, restore the direct remote auth state first.
    if (!hasVerifiedSQLiteAuth(teddyDatabase._db) && !hasUsableFileSession()) {
        const authRecovery = await teddyDatabase.restoreRemoteAuthState()
        if (authRecovery.restored) {
            // Mirror-restored keys are unproven — must never shortcut Session Server bootstrap or auto-revoke.
            setAuthSource(teddyDatabase._db, 'mirror-restore')
            setAuthConnectionVerified(teddyDatabase._db, false)
            log(`[ AUTH MIRROR ] Restored ${authRecovery.source} auth state (${authRecovery.keyRows} key rows).`)
        } else if (authRecovery.error) {
            log('[ AUTH MIRROR ] Remote auth state was unavailable or invalid.', 'yellow')
        }
    }
    if (hasVerifiedSQLiteAuth(teddyDatabase._db)) {
        if (teddyDatabase.scheduleRemoteAuthMirror('startup')) {
            log('[ AUTH MIRROR ] External auth state mirror scheduled.', 'cyan')
        }
    }

    await applyPersistedRuntimeSettings()
    if (!handler) handler = require('./handler')
    diskManager.start()

    // Re-read SESSION_ID from .env each time main() runs, so recursive calls after logout see the latest value.
    const _freshSessionID = readSessionIDFromEnv()
    if (_freshSessionID) process.env.SESSION_ID = _freshSessionID

    await checkAndHandleSessionFormat()

    global.errorRetryCount = getPersistedSessionErrorState().count
    if (global.errorRetryCount > 0) log(`Initial 408 retry count: ${global.errorRetryCount}`, 'yellow')

    cleanupExpiredSessionQuarantines('startup')

    // SESSION_ID is a provisioning/recovery source only — never an unconditional override for verified SQLite auth.
    const envSessionID = process.env.SESSION_ID?.trim() || ''
    const hasValidEnvSessionID = Boolean(
        envSessionID && SESSION_ID_PREFIX_RE.test(envSessionID)
    )
    const sqliteAuthReady = hasVerifiedSQLiteAuth(teddyDatabase._db)
    const currentSessionFingerprint = hasValidEnvSessionID
        ? fingerprintSessionId(envSessionID)
        : null
    const storedSessionFingerprints = [
        getSessionIdFingerprint(teddyDatabase._db),
    ].filter(Boolean)
    const revokedSessionFingerprints = [
        getSessionIdRevokedFingerprint(teddyDatabase._db),
    ].filter(Boolean)
    const sameSessionId = Boolean(
        currentSessionFingerprint && storedSessionFingerprints.includes(currentSessionFingerprint)
    )
    const sessionIdChanged = Boolean(
        currentSessionFingerprint &&
        storedSessionFingerprints.length > 0 &&
        !sameSessionId
    )
    const sessionIdRevoked = Boolean(
        currentSessionFingerprint && revokedSessionFingerprints.includes(currentSessionFingerprint)
    )
    const usableFileSession = hasUsableFileSession()

    log(`[ SESSION_ID ] ${hasValidEnvSessionID ? 'Configured (redacted)' : '(none)'}`, 'cyan')

    // Session ID input diagnostics — presence only, never raw values.
    {
        const _ssId = String(process.env.SESSION_ID || '').trim()
        const _ssValid = sessionServer.isTeddyHandle(_ssId)
        const _ssFlag = /^(1|true|yes|on)$/i.test(String(process.env.TEDDY_FORCE_SESSION_BOOTSTRAP || ''))
        if (_ssId) {
            if (!_ssValid) log('[ SESSION SERVER ] SESSION_ID: INVALID FORMAT (must be TEDDY-XMD~ + 4-20 letters/digits — check quotes/spaces)', 'yellow')
        } else if (_ssFlag) {
            log('[ SESSION SERVER ] TEDDY_FORCE_SESSION_BOOTSTRAP is set but no SESSION_ID is configured — the flag has no effect.', 'yellow')
        } else if (String(process.env.TEDDY_SESSION_SERVER_URL || '').trim()) {
            log('[ SESSION SERVER ] Server URL set but no SESSION_ID configured.', 'yellow')
        }
    }

    if (sessionIdRevoked) {
        log('[ SESSION_ID ] This session was logged out by WhatsApp. Add a fresh TEDDY-XMD~ Session ID as SESSION_ID, then restart.', 'red', true)
        checkEnvStatus()
        return
    }

    // A fingerprint mismatch is a warning, not permission to destroy a usable file session; TEDDY_FORCE_SESSION_BOOTSTRAP=true forces a replace.
    if (sessionServer.isTeddyHandle(envSessionID)) {
        await connectViaSessionServer({
            sessionId: envSessionID,
            fingerprint: currentSessionFingerprint,
            sqliteAuthReady,
            forceBootstrap: /^(1|true|yes|on)$/i.test(String(process.env.TEDDY_FORCE_SESSION_BOOTSTRAP || '')),
            usableFileSession,
        })
        checkEnvStatus()
        return
    }

    const forceSessionBootstrap = /^(1|true|yes|on)$/i.test(
        String(process.env.TEDDY_FORCE_SESSION_BOOTSTRAP || '')
    )
    const shouldBootstrapFromSessionId = hasValidEnvSessionID && (
        forceSessionBootstrap ||
        (!sqliteAuthReady && !usableFileSession)
    )

    if (shouldBootstrapFromSessionId) {
        global.SESSION_ID = envSessionID
        const replacingFileSession =
            (forceSessionBootstrap && sessionExists()) ||
            (!usableFileSession && sessionExists())

        if (replacingFileSession) {
            const reason = forceSessionBootstrap
                ? 'a forced SESSION_ID bootstrap'
                : 'an unusable existing file session'
            log(`[ SESSION_ID ] Applying ${reason} — preserving prior file auth first.`, 'yellow')
            const oldSessionPath = quarantineCurrentSessionForReplacement()
            if (oldSessionPath) {
                log(`[ SESSION ] Previous file auth preserved at ${path.basename(oldSessionPath)}.`, 'yellow')
            }
        } else {
            log('[ SESSION_ID MODE ] No usable local auth found — bootstrapping from SESSION_ID.', 'white')
        }

        if (!sessionExists()) {
            log('[ SESSION_ID ] Writing creds.json from SESSION_ID...', 'magenta')
            await fs.promises.mkdir(sessionDir, { recursive: true })
            try {
                await downloadSessionData()
                if (!hasUsableFileSession()) {
                    throw new Error('creds.json was not written or is invalid after SESSION_ID bootstrap')
                }
                log('[ SESSION_ID ] ✅ Session bootstrap saved successfully.', 'green')
            } catch (e) {
                log(`[ SESSION_ID ] ❌ Failed to bootstrap session: ${e.message}`, 'red', true)
                log('Retrying in 5 seconds...', 'yellow')
                await delay(5000)
                return main()
            }
        }

        invalidateSQLiteAuth(
            teddyDatabase._db,
            forceSessionBootstrap ? 'session-id-forced-bootstrap' : 'session-id-bootstrap'
        )
        rememberSessionIdFingerprint(currentSessionFingerprint)
        clearRevokedSessionIdFingerprint()
        await saveLoginMethod('session')
        log('[ SESSION_ID ] Connecting...', 'cyan')
        await startTeddyxBot()
        checkEnvStatus()
        return
    }

    if (hasValidEnvSessionID && sqliteAuthReady) {
        if (revokedSessionFingerprints.length > 0 && !sessionIdRevoked) {
            clearRevokedSessionIdFingerprint()
        }
        if (!sameSessionId) {
            rememberSessionIdFingerprint(currentSessionFingerprint)
            log('[ AUTH ] Linked the existing verified SQLite auth to the configured SESSION_ID fingerprint.', 'cyan')
        }
        log('[ AUTH ] Verified SQLite auth found; SESSION_ID is retained only as a recovery backup.', 'green')
    } else if (hasValidEnvSessionID && usableFileSession) {
        // Adopt the usable file session instead of quarantining it if fingerprint metadata is absent.
        if (!sameSessionId && currentSessionFingerprint) {
            if (sessionIdChanged) {
                log('[ SESSION_ID ] Configured fingerprint differs; retaining usable file auth. Set TEDDY_FORCE_SESSION_BOOTSTRAP=true only for an intentional replacement.', 'yellow')
            }
            const saved = rememberSessionIdFingerprint(currentSessionFingerprint)
            if (saved) {
                log('[ SESSION_ID ] Existing file auth adopted; fingerprint recorded in SQLite.', 'green')
            }
        }
        if (revokedSessionFingerprints.length > 0 && !sessionIdRevoked) {
            clearRevokedSessionIdFingerprint()
        }
        await saveLoginMethod('session')
        log('[ SESSION_ID ] Existing usable file session retained; rebuilding SQLite auth if needed.', 'cyan')
    } else {
        log('[ SESSION_ID ] No SESSION_ID in .env — checking for a saved session...', 'yellow')
    }

    // Integrity check on stored session
    await checkSessionIntegrityAndClean()

    // Use existing stored session if valid
    if (sessionExists()) {
        log('[ SESSION_ID ] Saved session found — continuing with it.', 'green')
        await startTeddyxBot()
        checkEnvStatus()
        return
    }

    // A verified SQLite auth state is complete on its own.
    if (hasVerifiedSQLiteAuth(teddyDatabase._db)) {
        log('[ AUTH ] Verified SQLite auth found; starting without session files.', 'green')
        await saveLoginMethod('session')
        await startTeddyxBot()
        checkEnvStatus()
        return
    }

    // Legacy fallback for databases created before complete auth storage.
    const restoredFromDB = await restoreSessionFromDB()
    if (restoredFromDB) {
        await saveLoginMethod('session')
        await startTeddyxBot()
        checkEnvStatus()
        return
    }

    // No SESSION_ID and no stored session — show the interactive login menu.
    log(chalk.black.bgYellowBright('[ LOGIN ] No SESSION_ID found and no stored session. Launching login menu...'), 'white')
    const loginMethod = await getLoginMethod()
    if (loginMethod === 'session') {
        if (sessionServer.isTeddyHandle(global.SESSION_ID)) {
            await connectViaSessionServer({
                sessionId: String(global.SESSION_ID).trim(),
                fingerprint: fingerprintSessionId(String(global.SESSION_ID).trim()),
                sqliteAuthReady: hasVerifiedSQLiteAuth(teddyDatabase._db),
                forceBootstrap: true,
                usableFileSession: false,
            })
            checkEnvStatus()
            return
        }
        try {
            await downloadSessionData()
            if (!sessionExists()) {
                throw new Error('Session file was not written — SESSION_ID may be corrupt or expired.')
            }
            log('[ LOGIN ] ✅ Session ID accepted. Connecting...', 'green')
        } catch (e) {
            log(`[ LOGIN ] ❌ Failed to load session: ${e.message}`, 'red', true)
            log('Please check your SESSION_ID and try again. Retrying in 5 seconds...', 'yellow')
            await delay(5000)
            return main()
        }
    }
    await startTeddyxBot()
    checkEnvStatus()
}

// ─── Keep-Alive HTTP Server ────────────────────────────────────────────────────

function startKeepAliveServer() {
    const express   = require('express');
    const http      = require('http');
    const app       = express();
    const START_TIME = Date.now();

    // Read-only status dashboard — server-rendered, no client JS, auto-refreshes.
    app.get('/', (req, res) => {
        const uptimeMs = Date.now() - START_TIME;
        const totalSeconds = Math.floor(uptimeMs / 1000);
        const days = Math.floor(totalSeconds / 86400);
        const hours = Math.floor((totalSeconds % 86400) / 3600);
        const minutes = Math.floor((totalSeconds % 3600) / 60);
        const seconds = totalSeconds % 60;

        const uptimeStr = days > 0
            ? `${days}d ${hours}h ${minutes}m ${seconds}s`
            : `${hours.toString().padStart(2, '0')}h ${minutes.toString().padStart(2, '0')}m ${seconds.toString().padStart(2, '0')}s`;

        const now = new Date();
        const dateStr = now.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
        const platform = detectPlatform();
        const connected = global.botState === 'connected';
        const botNum = global.currentSock?.user?.id?.split(':')[0];
        const loggedOut = global.teddyLoggedOut === true;
        const statusLabel = loggedOut ? 'LOGGED OUT' : (connected ? 'OPERATIONAL • ACTIVE' : (global.botState === 'connecting' ? 'CONNECTING' : 'OFFLINE'));
        const statusColor = connected ? '#00ffe0' : (global.botState === 'connecting' ? '#ffb703' : '#e94560');
        const loggedOutBanner = loggedOut
            ? '<div class="card" style="border-color:rgba(233,69,96,.65);box-shadow:0 0 24px rgba(233,69,96,.35)"><div class="card-title">⚠️ SESSION ENDED</div><div class="card-value small" style="color:#e94560">LOGGED OUT</div><div class="card-sub">inject a new session (SESSION_ID) or pair manually in the terminal, then restart the bot</div></div>'
            : ';';

        res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="refresh" content="10">
  <title>TEDDY-XMD ULTRA — Dashboard</title>
  <style>
    @import url('https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700;800&family=Space+Grotesk:wght@400;500;600;700&display=swap');
    :root {
      color-scheme: dark;
      --bg: #070b14;
      --panel: rgba(17, 25, 43, .78);
      --line: rgba(148, 163, 184, .15);
      --muted: #91a0b8;
      --cyan: #43e8ff;
      --violet: #a78bfa;
      --green: #4ade80;
    }
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      min-height: 100vh;
      padding: 42px 20px;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow-x: hidden;
      color: #edf5ff;
      font-family: 'DM Sans', sans-serif;
      background:
        radial-gradient(ellipse at 12% 8%, rgba(67,232,255,.14), transparent 34%),
        radial-gradient(ellipse at 90% 88%, rgba(167,139,250,.16), transparent 36%),
        linear-gradient(145deg, #070b14 0%, #0b1222 52%, #080d18 100%);
    }
    body::before, body::after {
      content: '';
      position: fixed;
      width: 280px; height: 280px;
      border-radius: 50%;
      filter: blur(90px);
      opacity: .16;
      pointer-events: none;
    }
    body::before { top: -130px; left: -100px; background: #22d3ee; }
    body::after { right: -120px; bottom: -140px; background: #8b5cf6; }
    .wrapper { width: 100%; max-width: 760px; position: relative; z-index: 1; }
    .header { text-align: center; margin-bottom: 30px; }
    .brand-mark {
      width: 62px; height: 62px; margin: 0 auto 17px;
      display: grid; place-items: center; border-radius: 20px;
      font-size: 30px;
      background: linear-gradient(145deg, rgba(67,232,255,.18), rgba(167,139,250,.2));
      border: 1px solid rgba(125,211,252,.28);
      box-shadow: 0 10px 40px rgba(34,211,238,.12), inset 0 1px rgba(255,255,255,.12);
    }
    .bot-name {
      font-family: 'Space Grotesk', sans-serif;
      font-size: clamp(2rem, 7vw, 3.25rem);
      line-height: 1.1; font-weight: 700; letter-spacing: -.055em;
      background: linear-gradient(100deg, #f8fafc 8%, #67e8f9 48%, #c4b5fd 92%);
      -webkit-background-clip: text; background-clip: text; color: transparent;
    }
    .tagline { margin-top: 10px; color: var(--muted); font-size: .76rem; font-weight: 700; letter-spacing: .22em; text-transform: uppercase; }
    .status-badge {
      display: inline-flex; align-items: center; gap: 9px;
      margin-top: 21px; padding: 9px 16px; border-radius: 999px;
      color: ${connected ? '#86efac' : (global.botState === 'connecting' ? '#fcd34d' : '#fda4af')};
      background: ${connected ? 'rgba(34,197,94,.10)' : (global.botState === 'connecting' ? 'rgba(245,158,11,.10)' : 'rgba(244,63,94,.10)')};
      border: 1px solid ${connected ? 'rgba(74,222,128,.25)' : (global.botState === 'connecting' ? 'rgba(251,191,36,.25)' : 'rgba(251,113,133,.25)')};
      font-size: .72rem; font-weight: 800; letter-spacing: .1em;
    }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: ${statusColor}; box-shadow: 0 0 13px ${statusColor}; animation: pulse 1.6s infinite; }
    @keyframes pulse { 50% { opacity: .42; transform: scale(.78); } }
    .dashboard-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 15px; margin: 0 auto 24px; }
    .card {
      min-width: 0; padding: 23px 21px; position: relative; overflow: hidden;
      text-align: left; border-radius: 20px;
      background: linear-gradient(145deg, rgba(20,31,52,.88), rgba(12,19,34,.82));
      border: 1px solid var(--line);
      box-shadow: 0 14px 35px rgba(0,0,0,.18), inset 0 1px rgba(255,255,255,.035);
      transition: transform .22s ease, border-color .22s ease, box-shadow .22s ease;
    }
    .card::after { content: ''; position: absolute; width: 110px; height: 110px; right: -55px; top: -65px; border-radius: 50%; background: rgba(67,232,255,.08); filter: blur(3px); }
    .card:hover { transform: translateY(-4px); border-color: rgba(103,232,249,.38); box-shadow: 0 18px 42px rgba(0,0,0,.28), 0 0 25px rgba(34,211,238,.07); }
    .card-title { position: relative; z-index: 1; display: flex; align-items: center; gap: 9px; margin-bottom: 15px; color: #9aabc3; font-size: .68rem; font-weight: 800; letter-spacing: .13em; }
    .card-value { position: relative; z-index: 1; color: #f1f7ff; font-family: 'Space Grotesk', sans-serif; font-size: clamp(1.15rem, 4vw, 1.65rem); font-weight: 700; line-height: 1.25; overflow-wrap: anywhere; }
    .card-value.small { font-size: clamp(.98rem, 3.2vw, 1.25rem); }
    .card-sub { position: relative; z-index: 1; margin-top: 9px; color: #74849d; font-size: .72rem; }
    .footer { padding: 19px 12px 0; text-align: center; color: #8494ad; font-size: .78rem; letter-spacing: .035em; }
    .footer strong { color: #67e8f9; font-weight: 800; }
    .footer-brand { color: #c4b5fd; font-weight: 700; }
    .refresh-note { margin-top: 12px; text-align: center; color: #64748b; font-size: .68rem; }
    @media (max-width: 520px) {
      body { padding: 30px 15px; align-items: flex-start; }
      .header { margin-bottom: 24px; }
      .dashboard-grid { gap: 11px; }
      .card { padding: 18px 15px; border-radius: 16px; }
      .card-title { font-size: .61rem; letter-spacing: .09em; }
      .card-sub { font-size: .66rem; }
    }
    @media (max-width: 350px) { .dashboard-grid { grid-template-columns: 1fr; } }
  </style>
</head>
<body>
<div class="wrapper">
  ${loggedOutBanner}
  <div class="header">
    <div class="brand-mark">🧸</div>
    <div class="bot-name">TEDDY-XMD ULTRA</div>
    <div class="tagline">King of Automation · Teddy Tech</div>
    <div class="status-badge">
      <span class="dot"></span> ${statusLabel}
    </div>
  </div>
  <div class="dashboard-grid">
    <div class="card">
      <div class="card-title">🖥️ PLATFORM</div>
      <div class="card-value small">${platform}</div>
      <div class="card-sub">deployment environment</div>
    </div>
    <div class="card">
      <div class="card-title">⏱ UPTIME</div>
      <div class="card-value">${uptimeStr}</div>
      <div class="card-sub">continuous runtime</div>
    </div>
    <div class="card">
      <div class="card-title">📅 DATE</div>
      <div class="card-value small">${dateStr}</div>
      <div class="card-sub">local server date</div>
    </div>
    <div class="card">
      <div class="card-title">📶 CONNECTION</div>
      <div class="card-value small">${connected ? `+${botNum}` : statusLabel}</div>
      <div class="card-sub">whatsapp session</div>
    </div>
  </div>
  <div class="footer">
    ⚡ Powered by <strong>Teddy Tech</strong> <span class="footer-brand">· TEDDY-XMD ULTRA</span>
  </div>
  <div class="refresh-note">⟳ dashboard auto-refreshes every 10 seconds</div>
</div>
</body>
</html>`);
    });

    app.get('/health', (req, res) => res.status(200).send('OK'));

    app.get('/health/details', async (req, res) => {
        try {
            const databaseHealth = teddyDatabase.getDatabaseHealth();
            const authStats = getSQLiteAuthStats(teddyDatabase._db);
            let antiDelete = null;
            try {
                antiDelete = require('./commands/owner/antidelete').getStoreStats();
            } catch (_) {}
            res.json({
                ok: databaseHealth.ok === true &&
                    (!databaseHealth.backupExists || databaseHealth.backupValid === true),
                botState: global.botState || 'unknown',
                database: {
                    sizeBytes: databaseHealth.databaseSizeBytes,
                    backupSizeBytes: databaseHealth.backupSizeBytes,
                    backupExists: databaseHealth.backupExists,
                    backupValid: databaseHealth.backupValid,
                    dirty: databaseHealth.dirty,
                    lastBackup: databaseHealth.lastBackup,
                    integrity: databaseHealth.lastIntegrityCheck,
                    maintenance: databaseHealth.maintenance,
                    remoteSync: databaseHealth.remoteSync,
                    authMirror: databaseHealth.authMirror,
                    postgres: databaseHealth.postgres,
                    mongo: databaseHealth.mongo,
                },
                stability: {
                    replayDrain: replayDrain.getStats(),
                },
                auth: {
                    verified: authStats.verified,
                    hasCreds: authStats.hasCreds,
                    totalKeys: authStats.totalKeys,
                    byType: authStats.byType,
                    pendingFileMigration: authStats.pendingFileMigration,
                    invalidReason: authStats.invalidReason,
                },
                antiDelete,
                storage: diskManager?.getReport?.() || null,
                telemetry: {
                    stats: (() => {
                        const rows = teddyDatabase.getRuntimeTelemetry(1000);
                        return {
                            total: rows.length,
                            eventTypes: rows.reduce((counts, row) => {
                                counts[row.eventType] = (counts[row.eventType] || 0) + row.count;
                                return counts;
                            }, {}),
                        };
                    })(),
                },
            });
        } catch (error) {
            res.status(503).json({ ok: false, error: error.message });
        }
    });

    // ── Web Chat UI: owner can read/send WhatsApp messages from a browser ──
    try {
        webChatHandle = require('./utils/webChat').attachChatUI(app, {
            getSock: () => global.currentSock || null,
            getBotState: () => global.botState || 'unknown',
            store,
            log,
        });
    } catch (e) {
        log('[ WEB ] Chat UI unavailable:', e.message, 'red');
    }

    // Optional HTTPS for the web chat. Phone browsers only allow the camera on HTTPS pages.
    // Set WEB_TLS_CERT and WEB_TLS_KEY to the PEM files of a real certificate. Without them the server stays on HTTP.
    let webTls = null;
    if (process.env.WEB_TLS_CERT && process.env.WEB_TLS_KEY) {
        try {
            webTls = {
                cert: fs.readFileSync(process.env.WEB_TLS_CERT),
                key: fs.readFileSync(process.env.WEB_TLS_KEY),
            };
        } catch (e) {
            log('[ WEB ] HTTPS disabled, could not read the certificate files:', e.message, 'red');
        }
    }
    const server = webTls ? require('https').createServer(webTls, app) : http.createServer(app);
    const webScheme = webTls ? 'https' : 'http';

    // Pterodactyl exposes the primary allocation as SERVER_PORT; other hosts
    // (Render/Koyeb/Heroku) use PORT. Bind whichever the platform provides.
    const PORTS_TO_TRY = process.env.SERVER_PORT
        ? [parseInt(process.env.SERVER_PORT, 10)]
        : process.env.PORT
            ? [parseInt(process.env.PORT, 10)]
            : [5000, 3000, 8000, 4000];

    let portIndex = 0;

    function tryListen() {
        if (portIndex >= PORTS_TO_TRY.length) return;
        const PORT = PORTS_TO_TRY[portIndex];
        server.listen(PORT, '0.0.0.0');

        server.once('listening', () => {
            log(`[ WEB ] listening on 0.0.0.0:${PORT} (${webScheme}) — open /chat`, 'cyan');
            const selfPingUrl = process.env.APP_URL || `${webScheme}://localhost:${PORT}/health`;
            const pingLib = selfPingUrl.startsWith('https') ? require('https') : http;
            setInterval(() => {
                pingLib.get(selfPingUrl, { rejectUnauthorized: false }, (r) => {}).on('error', () => {});
            }, 4 * 60 * 1000);
        });

        server.once('error', (err) => {
            if (err.code === 'EADDRINUSE') {
                portIndex++;
                tryListen();
            }
        });
    }

    tryListen();
    return server;
}

let keepAliveServer = null

global.__TEDDY_SHUTDOWN = async () => {
    if (global._shutdownPromise) return global._shutdownPromise
    global._shutdownRequested = true
    global._shutdownPromise = (async () => {
        log('[ SHUTDOWN ] Gracefully stopping TEDDY-XMD-ULTRA...', 'yellow')
        if (global._reconnectTimer) {
            clearTimeout(global._reconnectTimer)
            global._reconnectTimer = null
        }
        for (const interval of global._activeIntervals || []) clearInterval(interval)
        global._activeIntervals = []
        try { global._envWatcher?.close?.() } catch (_) {}
        try { diskManager?.stop?.() } catch (_) {}
        try { stopScheduledCleanups() } catch (_) {}
        // Anti-delete and group stats keep small in-memory debounce queues; flush both before closing SQLite.
        try { global.__TEDDY_FLUSH_ANTIDELETE?.() } catch (_) {}
        try { global.__TEDDY_FLUSH_GROUP_STATS?.() } catch (_) {}
        try {
            const sock = global.currentSock
            if (sock?.ws?.close) sock.ws.close()
            else if (sock?.end) sock.end(new Error('process shutdown'))
        } catch (_) {}
        try { keepAliveServer?.close?.() } catch (_) {}
        try { await teddyDatabase.shutdownDatabase() } catch (error) {
            log(`[ SHUTDOWN ] Database flush failed: ${error.message}`, 'red', true)
        }
        log('[ SHUTDOWN ] Complete.', 'green')
    })()
    return global._shutdownPromise
}

// ─── Standard stop signals ───────────────────────────────────────────────────
// SIGTERM (panel "Stop") / SIGINT (Ctrl-C) → run the same graceful routine
// above, then exit 0 (clean stop: no "crashed state", DB properly closed).
for (const teddySignal of ['SIGINT', 'SIGTERM']) {
    process.on(teddySignal, () => {
        global.__TEDDY_SHUTDOWN()
            .then(() => process.exit(0))
            .catch(() => process.exit(0));
    });
}

keepAliveServer = startKeepAliveServer();

// ─── Boot ──────────────────────────────────────────────────────────────────────

main().catch(err => log(`Fatal error: ${err.message}`, 'red', true))

process.on('uncaughtException', (err) => {
    if (err.code === 'ENOSPC' || err.errno === -28) {
        log('⚠️ ENOSPC: No space left on device. Attempting cleanup...', 'yellow')
        runFileSweep(null)
        return
    }
    log(`Uncaught Exception: ${err.message}`, 'red', true)
})

process.on('unhandledRejection', (err) => {
    if (err?.code === 'ENOSPC' || err?.errno === -28) {
        log('⚠️ ENOSPC in promise.', 'yellow')
        return
    }
    if (err?.message?.includes('rate-overlimit')) return
    if (err?.message?.includes('AUTH_STARTUP_VALIDATION_FAILED')) {
        log(`[ AUTH ] Startup recovery stopped safely: ${err.message.replace(/^AUTH_STARTUP_VALIDATION_FAILED:\s*/, '')}`, 'yellow')
        log('[ AUTH ] No auth data was cleared. Restore a known-good backup or explicitly re-pair.', 'yellow')
        return
    }
    log(`Unhandled Rejection: ${err?.message}`, 'red', true)
})

module.exports = { store }
