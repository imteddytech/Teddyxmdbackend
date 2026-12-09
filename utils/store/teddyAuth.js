// TEDDY authentication layer for .wdp (TEDDY-XMD-ULTRA).
//
// Owns WhatsApp authentication end to end: session directory resolution, session
// validation and restore, WA Web version resolution, the console formatter and the
// reconnect backoff shared by every connection attempt.
//
// Design notes
// ------------
//  * One absolute directory is used by every consumer (downloader, validator,
//    useMultiFileAuthState). TEDDY_SESSION_DIR may override the default.
//  * Baileys 7 reads `version`; a `waVersion` key is also set (see index.js) so the
//    resolved live version is honoured without breaking the config shape.
//  * Delays, retry counts and the disconnect table below are the fixed values this
//    runtime ships with.

'use strict';

const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const { resolveSessionDir } = require('./sessionPath');

// Chainable no-op stand-in, used only if chalk is missing entirely.
function makeChalkFallback() {
    const passthrough = (...args) => args.join(' ');
    return new Proxy(passthrough, {
        get(_t, prop) {
            if (prop === 'level') return 0;
            return new Proxy(passthrough, this);
        },
        apply(_t, _this, args) { return args.join(' '); },
    });
}

let chalk;
try {
    // chalk v5+ is ESM-only, so require() returns the namespace and the callable
    // instance lives on .default.
    const imported = require('chalk');
    chalk = imported?.default ?? imported;
} catch (_) {
    chalk = makeChalkFallback();
}

// ─────────────────────────────────────────────────────────────────────────────
// Console formatting — printLog()
// ─────────────────────────────────────────────────────────────────────────────

const TIME_ZONE = process.env.TIMEZONE || 'Africa/Harare';

function printLog(type, message) {
    const timeOptions = {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
        timeZone: TIME_ZONE,
    };
    const stamp = new Date().toLocaleTimeString('en-US', timeOptions);
    const colorMap = {
        info: chalk.blue,
        success: chalk.green,
        warning: chalk.yellow,
        error: chalk.red,
        connection: chalk.cyan,
        store: chalk.magenta,
    };
    const emojiMap = {
        info: '💡',
        success: '✅',
        warning: '⚠️',
        error: '❌',
        connection: '🔌',
        store: '🗄️',
    };
    const paint = colorMap[type] || chalk.white;
    const line = emojiMap[type] || '•';
    console.log(
        chalk.gray.bold('[' + stamp + ']') + ' ' + paint(line) + ' ' + paint(message),
    );
}

// ─────────────────────────────────────────────────────────────────────────────
// Session directory
// ─────────────────────────────────────────────────────────────────────────────

const SESSION_DIR = resolveSessionDir();

function ensureSessionDir() {
    if (!fs.existsSync(SESSION_DIR)) {
        fs.mkdirSync(SESSION_DIR, { recursive: true });
    }
    return SESSION_DIR;
}

// ─────────────────────────────────────────────────────────────────────────────
// Session-server downloader
// ─────────────────────────────────────────────────────────────────────────────

// Console output from this module goes through the bot's own log() when it is
// available (index.js sets global.log), so lines carry the runtime's colour and
// prefix instead of landing as raw white text in the middle of the boot log.
// Falls back to console.log when the module is used standalone, e.g. in tests.
function botLog(message, color = 'cyan') {
    if (typeof global.log === 'function') {
        try { return global.log(message, color); } catch (_) { /* fall through */ }
    }
    console.log(message);
}

// TEDDY-XMD~ handles from the session server.
//
// Protocol:
//   handle : "TEDDY-XMD~" + 4–20 letters/digits   (default body length 6)
//   fetch  : GET <server>/session/<handle>   Accept: text/plain
//   body   : "<prefix>~<base64(gzip(PAYLOAD))>"
//
// PAYLOAD comes in two shapes and both must work:
//
//   v2 bundle : { v: 2, files: { "creds.json": {...},
//                                "app-state-sync-key-<id>.json": {...},
//                                "app-state-sync-version-<id>.json": {...},
//                                "device-list-<id>.json": {...},
//                                "identity-key-<id>.json": {...} } }
//   legacy    : the creds.json object itself
//
// Session servers built after 2026-12-04 send v2 bundles from the pairing-code
// route, so writing the payload straight to creds.json leaves {v,files} where
// noiseKey/signedIdentityKey belong — validateSession() then treats the session
// as broken, clears the directory and the bot silently re-pairs. Bundles are
// therefore unpacked file by file. The QR route on those same servers still
// sends the legacy shape, and older servers only ever sent it, so the
// creds-only path stays as the fallback.
//
// The old JSON format ({ success, session }) is still understood too.
const DEFAULT_SESSION_SERVER_URL = 'https://teddy-xmdpair-5e0b0b4d9df0.herokuapp.com';
const SERVER_URL = (process.env.SESSION_SERVER_URL || DEFAULT_SESSION_SERVER_URL).replace(/\/+$/, '');
const REQUEST_TIMEOUT_MS = Number(process.env.SESSION_TIMEOUT_MS) || 20000;

const HANDLE_PREFIX = /^(TEDDY-XMD-ULTRA|TEDDY-XMD|ULTRA-X)~/i;
const HANDLE_BODY = /^[A-Za-z0-9]{4,20}$/;
const TERMINAL_STATUSES = new Set([401, 403, 404, 410]);

/** Accept TEDDY-XMD~ (main), TEDDY-XMD-ULTRA~ and ULTRA-X~ session handles. */
function parseSessionHandle(raw) {
    const input = String(raw || '').trim();
    if (!input) {
        throw new Error('No session ID given. Set SESSION_ID in .env or config.js.');
    }
    if (!HANDLE_PREFIX.test(input)) {
        throw new Error(
            'Invalid session ID. Use TEDDY-XMD~, TEDDY-XMD-ULTRA~, or ULTRA-X~ followed by 4-20 letters/digits.',
        );
    }
    const prefixMatch = HANDLE_PREFIX.exec(input);
    const prefix = `${prefixMatch[1].toUpperCase()}~`;
    const body = input.slice(prefixMatch[0].length);
    if (!HANDLE_BODY.test(body)) {
        throw new Error(
            `Invalid session ID body "${body}". Expected 4-20 letters or digits after the session prefix.`,
        );
    }
    return { handle: prefix + body, body, prefix };
}

/** base64 -> gunzip -> JSON, or a plain JSON body */
function decodeSessionPayload(payload) {
    const raw = String(payload || '').trim();
    if (!raw) throw new Error('Session server returned an empty response.');

    // legacy JSON shape: { success, session }
    if (raw.startsWith('{')) {
        let parsed;
        try {
            parsed = JSON.parse(raw);
        } catch {
            parsed = null;
        }
        if (parsed) {
            if (parsed.success === false) throw new Error('Session server returned a failure response.');
            const blob = parsed.session || parsed.creds || parsed;
            if (blob && typeof blob === 'object') return blob;
        }
    }

    // current shape: "<prefix>~<base64(gzip(json))>"
    const tilde = raw.indexOf('~');
    const encoded = tilde >= 0 ? raw.slice(tilde + 1) : raw;
    try {
        const buf = Buffer.from(encoded, 'base64');
        const json = zlib.gunzipSync(buf).toString('utf8');
        const parsed = JSON.parse(json);
        if (parsed && typeof parsed === 'object') return parsed;
    } catch {
        /* fall through to the error below */
    }

    // last attempt: maybe it is gzipped but not base64-wrapped
    try {
        const json = zlib.gunzipSync(Buffer.from(encoded, 'latin1')).toString('utf8');
        const parsed = JSON.parse(json);
        if (parsed && typeof parsed === 'object') return parsed;
    } catch {
        /* ignore */
    }

    throw new Error('Session server returned an invalid session blob (not gzip+base64 JSON).');
}

/** GET <server>/session/<handle> and return the credentials object */
async function fetchSessionCredentials(handle) {
    const url = `${SERVER_URL}/session/${encodeURIComponent(handle)}`;
    let response;
    try {
        response = await fetch(url, {
            headers: { Accept: 'text/plain, application/json' },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
    } catch (cause) {
        throw new Error(`Session server unreachable (${SERVER_URL}): ${cause.message}`);
    }

    const bodyText = (await response.text()).trim();

    if (!response.ok) {
        if (TERMINAL_STATUSES.has(response.status)) {
            throw new Error(
                `Session ID ${handle} was rejected by the session server (HTTP ${response.status}). ` +
                'It is unknown or has been revoked — generate a new one.',
            );
        }
        const detail = bodyText && bodyText.length < 200 ? ` — ${bodyText}` : '';
        throw new Error(`Session server returned HTTP ${response.status}${detail}`);
    }

    return decodeSessionPayload(bodyText);
}

/** Files a v2 bundle may carry. Anything else in the payload is ignored. */
const BUNDLE_FILE_RE = /^(creds\.json|app-state-sync-key-.*\.json|app-state-sync-version-.*\.json|device-list-.*\.json|identity-key-.*\.json)$/;

/**
 * True for the v2 all-in-one payload, false for a plain creds object.
 * A bundle with no creds.json is still a bundle — writeSessionBundle() rejects it
 * loudly rather than letting {v,files} be saved as if it were credentials.
 */
function isSessionBundle(payload) {
    return Boolean(
        payload &&
        typeof payload === 'object' &&
        payload.v === 2 &&
        payload.files &&
        typeof payload.files === 'object' &&
        !Array.isArray(payload.files),
    );
}

/**
 * Write every file of a v2 bundle into the session directory and return the
 * creds object.
 *
 * Filenames arrive from a remote server, so they are allowlisted by shape and
 * checked for separators — a bundle must never be able to write outside
 * SESSION_DIR. Files of the same family that the bundle does not mention are
 * removed, so keys from a previous pairing cannot linger next to a fresh one.
 * Unrelated files in the directory (msgsecrets.json, …) are left alone.
 */
function writeSessionBundle(files) {
    ensureSessionDir();

    const names = Object.keys(files).filter((name) => {
        if (typeof name !== 'string' || !BUNDLE_FILE_RE.test(name)) return false;
        if (name.includes('/') || name.includes('\\') || name.includes('..')) return false;
        return true;
    });

    const credsEntry = files['creds.json'];
    if (!names.includes('creds.json') || !credsEntry) {
        throw new Error('Session bundle is missing creds.json.');
    }

    for (const name of names) {
        const value = files[name];
        const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
        // Reject a corrupt entry instead of writing half a session.
        if (typeof value !== 'string') JSON.parse(text);
        fs.writeFileSync(path.join(SESSION_DIR, name), text, 'utf8');
    }

    // Drop same-family files this bundle did not bring.
    for (const existing of fs.readdirSync(SESSION_DIR)) {
        if (!BUNDLE_FILE_RE.test(existing)) continue;
        if (names.includes(existing)) continue;
        try {
            fs.rmSync(path.join(SESSION_DIR, existing), { force: true });
        } catch (_) { /* non-fatal: an unremovable stale key is not worth a crash */ }
    }

    const creds = typeof credsEntry === 'string' ? JSON.parse(credsEntry) : credsEntry;
    return creds;
}

/**
 * Persist a session payload locally and return its credentials object.
 * Accepts either the v2 bundle or the legacy creds-only object.
 */
async function saveSessionCredentials(payload) {
    if (isSessionBundle(payload)) {
        const creds = writeSessionBundle(payload.files);
        printLog('success', `Session bundle unpacked (${Object.keys(payload.files).length} files)`);
        return creds;
    }
    ensureSessionDir();
    const credsPath = path.join(SESSION_DIR, 'creds.json');
    fs.writeFileSync(credsPath, JSON.stringify(payload, null, 2), 'utf8');
    return payload;
}

/**
 * Download a session from the session server and store it locally.
 * Called from index.js as: await downloadSession(config.sessionId)
 */
async function downloadSession(sessionId) {
    const { handle } = parseSessionHandle(sessionId);
    // No handle, no URL: the operator knows what they configured, and a session
    // ID is a credential — it does not belong in a log line that gets pasted into
    // a support chat.
    botLog('[ 🔄 ] Downloading session credentials', 'cyan');
    const payload = await fetchSessionCredentials(handle);
    const bundled = isSessionBundle(payload);
    const creds = await saveSessionCredentials(payload);
    botLog(`[ ✅ ] Session saved (${bundled ? 'v2 bundle' : 'creds only'})`, 'green');
    return creds;
}

// ─────────────────────────────────────────────────────────────────────────────
// Session validation
// ─────────────────────────────────────────────────────────────────────────────

function validateSession() {
    const credsPath = path.join(SESSION_DIR, 'creds.json');
    // Self-heal first: a bundle in creds.json is repairable offline, and every
    // entry point that decides "is there a session?" comes through here. Judging
    // it as broken without trying is what left a restorable session sitting at
    // "creds.json is missing required fields".
    try { repairBundledSession(); } catch (_) {}
    try {
        if (!fs.existsSync(credsPath)) {
            return false;
        }
        const fileContents = fs.readFileSync(credsPath, 'utf8');
        if (!fileContents || fileContents.trim().length === 0) {
            printLog('warning', 'creds.json exists but is empty');
            return false;
        }
        try {
            const parsed = JSON.parse(fileContents);
            if (!parsed.noiseKey || !parsed.signedIdentityKey || !parsed.signedPreKey) {
                printLog('warning', 'creds.json is missing required fields');
                return false;
            }
            if (parsed.registered === false) {
                printLog('warning', 'Session not registered. Clearing for fresh pairing...');
                try {
                    fs.rmSync(SESSION_DIR, { recursive: true, force: true });
                } catch (err) { /* ignore */ }
                return false;
            }
            printLog('success', 'Valid and registered session credentials found');
            return true;
        } catch (err) {
            printLog('warning', 'creds.json contains invalid JSON');
            return false;
        }
    } catch (err) {
        printLog('error', 'Error checking session validity: ' + err.message);
        return false;
    }
}

/**
 * June prepareSession().
 *
 * Local credentials always win: the session server is only contacted when no valid
 * local session exists AND a SESSION_ID is configured.
 */
/**
 * Split a v2 bundle that is sitting in session/creds.json into the individual
 * files, without any network call.
 *
 * This is the recovery path for a bot that was built before the bundle fix and
 * stored the whole payload where the credentials belong. It matters because the
 * download-only fix cannot reach it: a panel that restores session/ from a
 * backup, or that waits at the login menu without a SESSION_ID, never calls
 * downloadSession() — so the envelope simply sat there, "creds.json is missing
 * required fields" on every boot, with nothing attempting to repair it.
 *
 * Returns true when it repaired something.
 */
function repairBundledSession() {
    const credsPath = path.join(SESSION_DIR, 'creds.json');
    try {
        if (!fs.existsSync(credsPath)) return false;
        const parsed = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
        if (!isSessionBundle(parsed)) return false;

        if (!fs.existsSync(credsPath + '.bundle-backup')) {
            fs.copyFileSync(credsPath, credsPath + '.bundle-backup');
        }
        const creds = writeSessionBundle(parsed.files);
        printLog(
            'warning',
            `creds.json was a v2 session bundle, not credentials — unpacked ${Object.keys(parsed.files).length} files in place. ` +
                'Copies of the old file kept as creds.json.bundle-backup.',
        );
        return Boolean(creds && creds.noiseKey);
    } catch (err) {
        printLog('error', `Could not repair session/creds.json: ${err.message}`);
        return false;
    }
}

async function prepareSession(sessionId) {
    ensureSessionDir();
    // A bundle in creds.json is repairable with no network — do it before
    // validateSession() can reject the session and send the user to re-pair.
    repairBundledSession();
    if (!sessionId) {
        if (validateSession()) {
            printLog('success', 'Existing session found. Using saved credentials');
            return true;
        }
        return false;
    }
    if (validateSession()) {
        return true;
    }
    try {
        await downloadSession(sessionId);
        await delay(2000);
        if (validateSession()) {
            printLog('success', 'Session file verified and valid');
            await delay(1000);
            return true;
        } else {
            printLog('error', 'Session Data Valid ❄️');
            return false;
        }
    } catch (err) {
        printLog('error', 'Error downloading session: ' + err.message);
        return false;
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// WhatsApp Web version resolution
// ─────────────────────────────────────────────────────────────────────────────

// Baileys pins a WA Web version at publish time. Once that pin ages out, WhatsApp
// rejects the handshake with 405 "Connection Failure" and the bot loops forever.
// So ask web.whatsapp.com for the live version instead of trusting the pin.
let consecutiveCloses = 0;
let cachedWaWebVersion = null;
let cachedWaWebVersionAt = 0;
const WA_VERSION_TTL_MS = 6 * 60 * 60 * 1000;

let fetchLatestBaileysVersionRef = null;
function bindVersionFetcher(fn) {
    fetchLatestBaileysVersionRef = fn;
}

async function resolveWaWebVersion() {
    const now = Date.now();
    if (cachedWaWebVersion && now - cachedWaWebVersionAt < WA_VERSION_TTL_MS) return cachedWaWebVersion;

    // 1) Baileys' own live resolver (present in newer builds)
    try {
        const baileysModule = require('@whiskeysockets/baileys');
        if (typeof baileysModule.fetchLatestWaWebVersion === 'function') {
            const result = await baileysModule.fetchLatestWaWebVersion();
            if (result?.version && result.isLatest !== false) {
                cachedWaWebVersion = result.version;
                cachedWaWebVersionAt = now;
                return result.version;
            }
        }
    } catch { /* ignore */ }

    // 2) read client_revision straight out of web.whatsapp.com/sw.js
    try {
        const response = await fetch('https://web.whatsapp.com/sw.js', {
            headers: { 'user-agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(10000),
        });
        const body = await response.text();
        const match = /client_revision\D{0,8}(\d{7,})/.exec(body);
        if (match) {
            const version = [2, 3000, Number(match[1])];
            cachedWaWebVersion = version;
            cachedWaWebVersionAt = now;
            return version;
        }
    } catch { /* ignore */ }

    // 3) fall back to whatever Baileys ships
    try {
        const { version } = await fetchLatestBaileysVersionRef();
        return version;
    } catch {
        return undefined;
    }
}

function invalidateWaWebVersion() {
    cachedWaWebVersion = null;
    cachedWaWebVersionAt = 0;
}

function noteConnectionOpen() {
    consecutiveCloses = 0;
}

function nextReconnectDelay() {
    consecutiveCloses += 1;
    return Math.min(5000 * Math.pow(1.6, consecutiveCloses - 1), 60000);
}

// Baileys disconnect codes -> readable names (shown in the console on connection close)
const DISCONNECT_REASONS = {
    401: 'loggedOut (session unlinked)',
    408: 'timedOut (no response from WhatsApp)',
    411: 'multideviceMismatch',
    428: 'connectionClosed (socket dropped)',
    440: 'connectionReplaced (same session open somewhere else!)',
    500: 'badSession (session file is broken)',
    501: 'restartRequired',
    503: 'unavailable (WhatsApp service unavailable)',
    515: 'restartRequired (needs a restart)',
};

// ─────────────────────────────────────────────────────────────────────────────

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = {
    SESSION_DIR,
    SERVER_URL,
    DEFAULT_SESSION_SERVER_URL,
    printLog,
    ensureSessionDir,
    validateSession,
    prepareSession,
    downloadSession,
    parseSessionHandle,
    decodeSessionPayload,
    isSessionBundle,
    writeSessionBundle,
    repairBundledSession,
    saveSessionCredentials,
    resolveWaWebVersion,
    invalidateWaWebVersion,
    bindVersionFetcher,
    noteConnectionOpen,
    nextReconnectDelay,
    DISCONNECT_REASONS,
    delay,
};
