/**
 * AutoBio — rotates the WhatsApp About note on a schedule.
 *
 *   .bio                 dashboard
 *   .bio <text> [8h]     set manually
 *   .bio clear           clear
 *   .bio on / off        enable / disable rotation
 *   .bio info            full guide
 *   .bio now             rotate once immediately
 *   .bio add <text>      add a pool entry (stores only)
 *   .bio remove <n>      remove entry n
 *   .bio pool            list the pool
 *   .bio every <time>    interval, 15m..7d
 *   .bio reset           restore defaults, rotation stays off
 *
 * ── Why this file is careful about detection ──────────────────────────────
 *
 * Every rotation is a GraphQL mutation (`xwa2_update_text_status`). That
 * query id rotates server-side, so a rotation WILL eventually fail. Two
 * things make that survivable:
 *
 *   1. `writeTextStatus` (in about.js) throws unless the response carries
 *      the mutation's data path. Without that, a stale id would look like
 *      success and the failure counter below would never fire.
 *   2. Success is defined by the READ-BACK, not by the mutation's answer.
 *      A rotation only counts as good when the note the server returns
 *      matches what was sent.
 *
 * Three consecutive failures pause AutoBio with a reason rather than
 * retrying forever.
 *
 * ── Re-arming ─────────────────────────────────────────────────────────────
 *
 * The timer is a self-scheduling setTimeout, re-armed from persisted state.
 *
 * Note: `utils/notes.js` and `utils/pinger.js` export an `onBotConnected`
 * hook that nothing ever calls — those hooks are dead in this repo. AutoBio
 * does not rely on them. It is re-armed from index.js next to the anti
 * listeners, which is the one boot path proven to run.
 */

// The About write mechanism lives in utils/, not commands/, so it never
// competes with this file for the `about` name.
const aboutCmd = (() => {
    try {
        return require('../../utils/aboutTextStatus');
    } catch {
        return null;
    }
})();

const TAG = '[ AUTOBIO ]';
const MIN_INTERVAL_SEC = 15 * 60;
const MAX_INTERVAL_SEC = 7 * 24 * 3600;
const DEFAULT_INTERVAL_SEC = 6 * 3600;
const MAX_POOL = 20;
const MAX_FAILURES = 3;

const DEFAULT_POOL = ['Available for chatting', 'Busy right now 💤', 'Smile 😊'];

function log(line) {
    try {
        console.log(`${TAG} ${line}`);
    } catch {
        /* console unavailable */
    }
}

/** Storage is flat key/value with no session column, so namespace by bot. */
function keys(botNumber) {
    return {
        state: `autobio:state:${botNumber}`,
        pool: `autobio:pool:${botNumber}`,
    };
}

function botNumberOf(sock) {
    const raw = sock?.user?.id || '';
    return String(raw).split(':')[0].split('@')[0] || 'default';
}

function defaultState() {
    return {
        enabled: false,
        intervalSec: DEFAULT_INTERVAL_SEC,
        index: 0,
        nextRunAt: 0,
        lastRunAt: 0,
        failures: 0,
        lastError: null,
        lastErrorKind: null,
    };
}

function getDb() {
    try {
        return require('../../database');
    } catch {
        return null;
    }
}

function loadState(botNumber) {
    const db = getDb();
    if (!db) return defaultState();
    try {
        return { ...defaultState(), ...(db.getBotSetting(keys(botNumber).state) || {}) };
    } catch {
        return defaultState();
    }
}

function saveState(botNumber, state) {
    const db = getDb();
    if (!db) return;
    try {
        db.setBotSetting(keys(botNumber).state, state);
    } catch (err) {
        log(`could not persist state: ${err?.message || err}`);
    }
}

function loadPool(botNumber) {
    const db = getDb();
    if (!db) return [...DEFAULT_POOL];
    try {
        const stored = db.getBotSetting(keys(botNumber).pool);
        return Array.isArray(stored) ? stored : [...DEFAULT_POOL];
    } catch {
        return [...DEFAULT_POOL];
    }
}

function savePool(botNumber, pool) {
    const db = getDb();
    if (!db) return;
    try {
        db.setBotSetting(keys(botNumber).pool, pool);
    } catch (err) {
        log(`could not persist pool: ${err?.message || err}`);
    }
}

/** Only one timer exists per process, regardless of how often we arm. */
let timer = null;
let inFlight = false;
let armedSock = null;

function clearTimer() {
    if (timer) {
        clearTimeout(timer);
        timer = null;
    }
}

function humanInterval(seconds) {
    if (seconds >= 86400 && seconds % 86400 === 0) return `${seconds / 86400} day(s)`;
    if (seconds >= 3600 && seconds % 3600 === 0) return `${seconds / 3600} hour(s)`;
    if (seconds % 60 === 0) return `${seconds / 60} minute(s)`;
    return `${seconds}s`;
}

function humanUntil(ms) {
    if (ms <= 0) return 'now';
    const total = Math.round(ms / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.round((total % 3600) / 60);
    if (h && m) return `${h}h ${m}m`;
    if (h) return `${h}h`;
    return `${m}m`;
}

/**
 * Read the live About. Prefers the about command's own read-back so the two
 * features cannot disagree about what "current" means.
 */
async function currentAbout(sock) {
    try {
        const result = await aboutCmd?.readAbout?.(sock);
        return result || { ok: false, text: '' };
    } catch (err) {
        return { ok: false, text: '', reason: err?.message || 'read failed' };
    }
}

/**
 * Perform one rotation. Returns { ok, kind, detail }.
 *
 * `kind` distinguishes a server rejection from an unverifiable response, so
 * the dashboard can say which happened.
 */
async function rotate(sock, botNumber, reason) {
    if (inFlight) {
        log('rotation skipped — one is already running');
        return { ok: false, kind: 'busy', detail: 'another rotation is in flight' };
    }
    inFlight = true;

    try {
        const pool = loadPool(botNumber);
        if (!pool.length) {
            log('pool is empty — nothing to rotate to');
            return {
                ok: false,
                kind: 'empty',
                detail: 'the pool is empty; add entries with .bio add <text>',
            };
        }

        if (!aboutCmd?.writeAbout) {
            return { ok: false, kind: 'unavailable', detail: 'the about command is unavailable' };
        }

        const state = loadState(botNumber);
        const nextIndex = state.index % pool.length;
        const text = pool[nextIndex];

        log(`rotating to [${nextIndex}] ${JSON.stringify(text)} (${reason})`);

        let write;
        try {
            write = await aboutCmd.writeAbout(sock, text, 86400);
        } catch (err) {
            const kind = err?.code === 'rejected' ? 'rejected' : 'unverified';
            log(`write failed [${kind}]: ${err?.message || err}`);
            return { ok: false, kind, detail: err?.message || String(err) };
        }

        // Success is the read-back agreeing, not the mutation acking.
        const after = await currentAbout(sock);
        if (!after.ok) {
            return { ok: false, kind: 'unverified', detail: 'could not read back to confirm' };
        }
        if (after.text !== text) {
            return {
                ok: false,
                kind: 'unverified',
                detail: `server stored ${JSON.stringify(after.text || '')} instead`,
            };
        }

        const next = {
            ...state,
            index: (nextIndex + 1) % pool.length,
            lastRunAt: Date.now(),
            nextRunAt: Date.now() + state.intervalSec * 1000,
            failures: 0,
            lastError: null,
            lastErrorKind: null,
        };
        saveState(botNumber, next);
        log(`rotated OK -> ${JSON.stringify(text)}, next in ${humanInterval(state.intervalSec)}`);
        return { ok: true, text, nextRunAt: next.nextRunAt };
    } finally {
        inFlight = false;
    }
}

/** Arm the timer from persisted state. Safe to call repeatedly. */
function arm(sock) {
    if (!sock) return;
    armedSock = sock;
    clearTimer();

    const botNumber = botNumberOf(sock);
    const state = loadState(botNumber);
    if (!state.enabled) {
        log('disabled — no timer armed');
        return;
    }

    // A session that has been offline for a while must not fire a burst of
    // rotations the moment it reconnects. If the scheduled time has passed,
    // rotate once shortly after arming, then continue normally.
    const overdue = !state.nextRunAt || state.nextRunAt <= Date.now();
    const delay = overdue ? 5000 : Math.min(state.nextRunAt - Date.now(), 2147483647);

    log(
        `armed for ${overdue ? 'an overdue catch-up in 5s' : `in ${humanUntil(delay)}`} ` +
            `(interval ${humanInterval(state.intervalSec)})`,
    );

    timer = setTimeout(async () => {
        const current = loadState(botNumber);
        if (!current.enabled) {
            log('timer fired but AutoBio is disabled — stopping');
            return;
        }

        const result = await rotate(sock, botNumber, 'scheduled');

        if (!result.ok) {
            const failed = {
                ...loadState(botNumber),
                failures: (loadState(botNumber).failures || 0) + 1,
                lastError: result.detail,
                lastErrorKind: result.kind,
            };
            if (failed.failures >= MAX_FAILURES) {
                failed.enabled = false;
                failed.nextRunAt = 0;
                log(`auto-disabled after ${failed.failures} failures: ${result.detail}`);
            }
            saveState(botNumber, failed);
        }

        if (loadState(botNumber).enabled) arm(sock);
    }, Math.max(delay, 0));

    if (typeof timer.unref === 'function') timer.unref();
}

/** Called from index.js at boot, next to the anti listeners. */
function initializeAutoBio(sock) {
    if (!sock) return false;
    const botNumber = botNumberOf(sock);
    const state = loadState(botNumber);
    if (state.enabled) arm(sock);
    return state.enabled;
}

/** Parse a duration token: 30m, 8h, 1d, 1w. */
function parseInterval(input) {
    const match = String(input).match(/^(\d+)\s*(m|min|mins|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)$/i);
    if (!match) return null;
    const amount = Number(match[1]);
    const unit = match[2].toLowerCase();
    const per = unit.startsWith('m')
        ? 60
        : unit.startsWith('h')
          ? 3600
          : unit.startsWith('d')
            ? 86400
            : 604800;
    return amount * per;
}

module.exports = {
    name: 'bio',
    // Existing commands already own these names — do not claim them:
    //   'status' -> botstatus, 'about' -> botinfo
    aliases: ['autobio', 'setabout', 'setbio'],
    description: 'Read or set the About note, optionally rotating on a schedule',
    usage: '.bio | .bio <text> | .bio on | .bio info',
    ownerOnly: true,
    groupOnly: false,

    // internals, exported for index.js and for tests
    initializeAutoBio,
    arm,
    clearTimer,
    loadState,
    saveState,
    loadPool,
    savePool,
    rotate,
    DEFAULT_POOL,
    MIN_INTERVAL_SEC,
    MAX_INTERVAL_SEC,
    DEFAULT_INTERVAL_SEC,
    MAX_POOL,
    MAX_FAILURES,

    async execute(sock, msg, args, extra = {}) {
        const reply = extra.reply;
        const botNumber = botNumberOf(sock);
        const raw = Array.isArray(args) ? args.join(' ') : String(args || '');
        const input = raw.trim();
        const state = loadState(botNumber);
        const pool = loadPool(botNumber);

        // ── dashboard ────────────────────────────────────────────────────────
        if (!input) {
            const live = await currentAbout(sock);
            const lines = ['⚡ *JUNE-X AUTO BIO*', ''];

            if (state.enabled) {
                lines.push('🟢 *ENABLED*');
            } else if (state.failures >= MAX_FAILURES) {
                lines.push('🔴 *DISABLED* (paused after repeated failures)');
                if (state.lastError) lines.push(`_${state.lastError}_`);
            } else {
                lines.push('🔴 *DISABLED*');
            }

            lines.push('────────────────────', '📝 *WHATSAPP ABOUT*');
            lines.push(live?.text ? `_"${live.text}"_` : '_nothing set_');
            lines.push('', '🔄 *AUTOBIO*');
            lines.push(`State      : ${state.enabled ? 'on' : 'off'}`);
            lines.push(`Interval   : ${humanInterval(state.intervalSec)}`);
            lines.push(`Pool       : ${pool.length} ${pool.length === 1 ? 'entry' : 'entries'}`);
            lines.push(
                `Next run   : ${state.enabled && state.nextRunAt ? `in ${humanUntil(state.nextRunAt - Date.now())}` : '—'}`,
            );
            lines.push('────────────────────');
            lines.push('◦ `.bio on` / `.bio off`', '◦ `.bio now`', '◦ `.bio info`');
            lines.push('', '_Type `.bio info` for the full guide._');

            return reply(lines.join('\n'));
        }

        const lower = input.toLowerCase();

        // ── info ─────────────────────────────────────────────────────────────
        if (lower === 'info' || lower === 'help') {
            return reply(
                [
                    '📖 *AUTO BIO — GUIDE*',
                    '',
                    '*APPEARANCE*',
                    '`.bio <text>` — set your About',
                    '`.bio <text> 8h` — set with a duration',
                    '`.bio clear` — remove your About',
                    '',
                    '*ROTATION*',
                    '`.bio on` / `.bio off`',
                    '`.bio now` — rotate immediately',
                    '`.bio every 6h` — interval (15m–7d)',
                    '',
                    '*POOL*',
                    '`.bio add <text>` — add an entry',
                    '`.bio remove <n>` — remove entry n',
                    '`.bio pool` — list entries',
                    '`.bio reset` — restore defaults',
                    '',
                    `_Entries are ${50} characters max and always expire after 24 hours._`,
                ].join('\n'),
            );
        }

        // ── rotation on / off ────────────────────────────────────────────────
        if (lower === 'on' || lower === 'enable') {
            if (!pool.length) {
                return reply(
                    '⚠️ *The pool is empty.*\n\n' +
                        '_Add entries first:_ `.bio add Free to chat`',
                );
            }
            const nextState = {
                ...state,
                enabled: true,
                failures: 0,
                lastError: null,
                nextRunAt: Date.now() + state.intervalSec * 1000,
            };
            saveState(botNumber, nextState);
            arm(sock);
            return reply(
                `✅ *AutoBio on.*\n\n` +
                    `_First rotation in ${humanInterval(state.intervalSec)}._\n` +
                    `_Pool: ${pool.length} ${pool.length === 1 ? 'entry' : 'entries'}._\n\n` +
                    '_Your About is untouched until then._',
            );
        }

        if (lower === 'off' || lower === 'disable') {
            clearTimer();
            saveState(botNumber, { ...state, enabled: false, nextRunAt: 0 });
            return reply('🛑 *AutoBio off.*\n\n_Your About keeps its current value._');
        }

        // ── rotate now ───────────────────────────────────────────────────────
        if (lower === 'now' || lower === 'rotate') {
            const result = await rotate(sock, botNumber, 'manual .bio now');
            if (result.ok) {
                return reply(`🔄 *Rotated.*\n\n_"${result.text}"_\n\n_Expires in 24 hours._`);
            }
            if (result.kind === 'empty') {
                return reply(`⚠️ *${result.detail}*\n\n_Add one with_ \`.bio add <text>\``);
            }
            if (result.kind === 'busy') {
                return reply('⏳ *A rotation is already running.*\n\n_Try again in a moment._');
            }
            return reply(
                `❌ *Rotation failed.*\n\n_${result.detail}_\n\n` +
                    '_Your About was not changed._',
            );
        }

        // ── pool listing ─────────────────────────────────────────────────────
        if (lower === 'pool') {
            if (!pool.length) {
                return reply('📋 *Pool is empty.*\n\n_Add entries:_ `.bio add Free to chat`');
            }
            const body = pool
                .map((entry, i) => {
                    const marker = state.enabled && i === state.index % pool.length ? ' ←' : '';
                    return `${i + 1}. ${entry}${marker}`;
                })
                .join('\n');
            return reply(`📋 *POOL* (${pool.length}/${MAX_POOL})\n\n${body}\n\n_← marks the next entry._`);
        }

        // ── add / remove ─────────────────────────────────────────────────────
        if (lower.startsWith('add ')) {
            const entry = input.slice(4).trim();
            if (!entry) return reply('❌ *Give some text.*\n\n_`.bio add Free to chat`_');
            if (entry.length > 50) {
                return reply(
                    `❌ *Too long.*\n\n_${entry.length} characters, the limit is 50._`,
                );
            }
            if (pool.length >= MAX_POOL) {
                return reply(`❌ *The pool is full.*\n\n_Maximum is ${MAX_POOL} entries._`);
            }
            if (pool.includes(entry)) {
                return reply(`❌ *Already in the pool.*\n\n_"${entry}"_`);
            }
            const nextPool = [...pool, entry];
            savePool(botNumber, nextPool);
            return reply(
                `✅ *Added.*\n\n_"${entry}"_\n\n_Pool: ${nextPool.length}/${MAX_POOL}._\n` +
                    '_Your About has not changed._',
            );
        }

        if (lower.startsWith('remove ')) {
            const n = Number(input.slice(7).trim());
            if (!Number.isInteger(n) || n < 1 || n > pool.length) {
                return reply(
                    `❌ *Pick a number between 1 and ${pool.length}.*\n\n_See_ \`.bio pool\``,
                );
            }
            const removed = pool[n - 1];
            const nextPool = pool.filter((_, i) => i !== n - 1);
            savePool(botNumber, nextPool);
            const nextIndex = state.index >= nextPool.length ? 0 : state.index;
            saveState(botNumber, { ...state, index: nextIndex });
            return reply(`🗑️ *Removed.*\n\n_"${removed}"_\n\n_Pool: ${nextPool.length} left._`);
        }

        // ── interval ─────────────────────────────────────────────────────────
        if (lower.startsWith('every ')) {
            const seconds = parseInterval(input.slice(6).trim());
            if (seconds === null) {
                return reply(
                    '❌ *Give an interval.*\n\n_Examples:_ `.bio every 30m`, `.bio every 6h`, `.bio every 1d`',
                );
            }
            if (seconds < MIN_INTERVAL_SEC) {
                return reply(
                    `❌ *Too frequent.*\n\n_Minimum is ${humanInterval(MIN_INTERVAL_SEC)} ` +
                        '— each rotation is a server write._',
                );
            }
            if (seconds > MAX_INTERVAL_SEC) {
                return reply(`❌ *Too long.*\n\n_Maximum is ${humanInterval(MAX_INTERVAL_SEC)}._`);
            }
            const nextState = {
                ...state,
                intervalSec: seconds,
                nextRunAt: state.enabled ? Date.now() + seconds * 1000 : 0,
            };
            saveState(botNumber, nextState);
            if (state.enabled) arm(sock);
            return reply(`✅ *Interval set to ${humanInterval(seconds)}.*`);
        }

        // ── reset ────────────────────────────────────────────────────────────
        if (lower === 'reset') {
            clearTimer();
            savePool(botNumber, [...DEFAULT_POOL]);
            saveState(botNumber, defaultState());
            return reply(
                '♻️ *Reset to defaults.*\n\n' +
                    `_Pool restored to ${DEFAULT_POOL.length} entries, interval ${humanInterval(DEFAULT_INTERVAL_SEC)}._\n` +
                    '_AutoBio is **off** — turn it on with_ `.bio on`',
            );
        }

        // ── clear the About ──────────────────────────────────────────────────
        if (lower === 'clear') {
            if (!aboutCmd?.writeAbout) {
                return reply('❌ *The about module is unavailable.*');
            }
            try {
                await aboutCmd.writeAbout(sock, '', 0);
            } catch (err) {
                return reply(`❌ *Could not clear.*\n\n_${err?.message || err}_`);
            }
            const after = await currentAbout(sock);
            if (after.ok && !after.text) {
                return reply('✅ *About cleared.*');
            }
            return reply('⚠️ *Sent, but could not confirm.*\n\n_Check the console._');
        }

        // ── manual set ───────────────────────────────────────────────────────
        if (!aboutCmd?.writeAbout) {
            return reply('❌ *The about module is unavailable.*');
        }

        // trailing duration token, if any
        const durMatch = input.match(/(?:^|\s)(\d+)\s*(m|min|mins|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)$/i);
        let bodyText = input;
        let seconds = 86400;
        if (durMatch) {
            const parsed = parseInterval(durMatch[1] + durMatch[2]);
            if (parsed) {
                seconds = parsed;
                bodyText = input.slice(0, durMatch.index).trim();
            }
        }

        if (bodyText.length > 50) {
            return reply(
                `❌ *Too long.*\n\n_${bodyText.length} characters, the limit is 50._\n` +
                    `_Trim ${bodyText.length - 50} and try again._`,
            );
        }

        try {
            await aboutCmd.writeAbout(sock, bodyText, seconds);
        } catch (err) {
            const code = err?.code || 'unverified';
            if (code === 'rejected') {
                return reply(
                    `❌ *WhatsApp rejected it.*\n\n_${err?.message || 'unknown'}_\n\n_Nothing changed._`,
                );
            }
            return reply(
                `⚠️ *Could not verify.*\n\n_${err?.message || 'unknown'}_\n\n_Nothing confirmed._`,
            );
        }

        const after = await currentAbout(sock);
        if (!after.ok) {
            return reply(`✅ *Sent:* _${bodyText}_\n\n_Could not read it back to confirm._`);
        }
        if (after.text !== bodyText) {
            return reply(
                `⚠️ *Sent, but the read-back differs.*\n\n` +
                    `*Sent:* _${bodyText}_\n*Stored:* _${after.text || '(empty)'}_`,
            );
        }

        // A manual change resets the rotation countdown so a scheduled
        // rotation cannot clobber it moments later.
        if (state.enabled) {
            saveState(botNumber, {
                ...state,
                nextRunAt: Date.now() + state.intervalSec * 1000,
                failures: 0,
            });
            arm(sock);
        }

        return reply(
            `✅ *About set and confirmed.*\n\n_"${bodyText}"_\n\n` +
                `*Expires in ${humanInterval(seconds)}  ·  ${bodyText.length}/50 characters*` +
                (state.enabled ? '\n_Countdown reset._' : ''),
        );
    },
};
