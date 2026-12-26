'use strict';
// Bot clones: each one is a separate process with its own session, local DB and
// remote bot_id, so no setting is ever shared with the main bot or another clone.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fork } = require('child_process');

const MAX_CLONES = 5;
const KEY = 'botClones';
const SESSION_RE = /^(?:TEDDY-XMD-ULTRA|TEDDY-XMD|ULTRA-X)~\S+$/i;
const DROP_ENV = ['SESSION_ID', 'PAIRING_NUMBER', 'PN', 'TEDDY_PN', 'BOT_ID', 'OWNER_NUMBER', 'PORT',
    'SERVER_PORT', 'APP_URL', 'TEDDY_START_TIME', 'TEDDY_DB_FILE', 'TEDDY_DB_BACKUP_FILE',
    'TEDDY_LEGACY_DB_FILE', 'TEDDY_LEGACY_DB_BACKUP_FILE', 'TEDDY_NOTES_DIR', 'WEB_TLS_CERT', 'WEB_TLS_KEY'];

function createManager(opts = {}) {
    const root = opts.root || path.join(__dirname, '..', 'clones');
    const entry = opts.entry || path.join(__dirname, '..', 'index.js');
    const getDb = () => opts.database || require('../database');
    const linkTimeoutMs = opts.linkTimeoutMs || 3 * 60 * 1000;
    const running = new Map(); // slot -> { child, status, tries, stopped }
    let restored = false;

    const load = () => {
        const list = getDb().getBotSetting(KEY);
        return Array.isArray(list) ? list : [];
    };
    const save = (list) => getDb().setBotSetting(KEY, list);
    const dirOf = (slot) => path.join(root, `clone${slot}`);
    const hasCreds = (slot) => fs.existsSync(path.join(dirOf(slot), 'session', 'creds.json'));

    // Stable per account, so re-cloning the same number gets its old settings back.
    const botIdOf = (c) => '999' + (c.type === 'pair'
        ? c.number
        : BigInt('0x' + crypto.createHash('sha256').update(c.sessionId).digest('hex').slice(0, 14)).toString());

    function envFor(c) {
        const env = { ...process.env };
        for (const k of DROP_ENV) delete env[k];
        const dir = dirOf(c.slot);
        Object.assign(env, {
            TEDDY_CLONE: String(c.slot),
            TEDDY_BOT_ID: botIdOf(c),
            TEDDY_SESSION_DIR: path.join(dir, 'session'),
            TEDDY_DB_DIR: path.join(dir, 'database'),
            TEDDY_DATA_DIR: path.join(dir, 'data'),
        });
        if (c.number) env.TEDDY_CLONE_NUMBER = c.number;
        if (c.type === 'session') env.SESSION_ID = c.sessionId;
        else if (!hasCreds(c.slot)) env.PAIRING_NUMBER = c.number;
        return env;
    }

    function remove(slot) {
        const state = running.get(slot);
        if (state) {
            state.stopped = true;
            clearTimeout(state.timer);
            state.child?.kill('SIGTERM');
            running.delete(slot);
        }
        const list = load();
        save(list.filter((c) => c.slot !== slot));
        const wipe = () => { try { fs.rmSync(dirOf(slot), { recursive: true, force: true }); } catch (_) {} };
        const child = state?.child;
        if (child && child.exitCode === null && child.signalCode === null) child.once('exit', wipe);
        else wipe();
        return list.some((c) => c.slot === slot);
    }

    function start(clone, notify = () => {}, isNew = false, tries = 0) {
        const dir = dirOf(clone.slot);
        fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.env'),
            clone.type === 'session' ? `SESSION_ID=${clone.sessionId}\n` : 'SESSION_ID=\n');

        // stdout is ignored on purpose: it prints the clone user's private messages.
        const child = fork(entry, [], {
            cwd: dir,
            env: envFor(clone),
            execArgv: ['--max-old-space-size=256'],
            stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        });
        const state = { child, status: 'starting', tries, stopped: false, codeSent: false };
        running.set(clone.slot, state);
        child.stderr.on('data', () => {}); // drain so the pipe never blocks

        const fail = (reason) => {
            if (state.stopped) return;
            remove(clone.slot);
            notify(`❌ Clone ${clone.slot} removed: ${reason}`);
        };
        if (isNew) state.timer = setTimeout(() => fail('it was not linked in time. Try again.'), linkTimeoutMs);

        child.on('message', (m) => {
            if (state.stopped || !m) return;
            if (m.type === 'code' && isNew && !state.codeSent) {
                state.codeSent = true;
                notify(`🔐 Clone ${clone.slot} pairing code for ${clone.number}: *${m.code}*\n\n`
                    + 'On that phone: WhatsApp → Linked devices → Link a device → Link with phone number instead.\n\n'
                    + 'ℹ️ Once linked, this account joins the Teddy group and follows the Teddy channels.');
            } else if (m.type === 'open') {
                clearTimeout(state.timer);
                const first = state.status !== 'online' && isNew;
                state.status = 'online';
                state.tries = 0;
                const list = load();
                const clash = m.number && (m.number === opts.mainNumber?.()
                    || list.some((c) => c.slot !== clone.slot && c.number === m.number));
                if (clash) return fail('that account is already running on this server.');
                const saved = list.find((c) => c.slot === clone.slot);
                if (saved && m.number) { saved.number = m.number; clone.number = m.number; save(list); }
                if (first) { isNew = false; notify(`✅ Clone ${clone.slot} is online (${m.number || 'linked'}).`); }
            } else if (m.type === 'loggedout') {
                fail('the device was unlinked.');
            } else if (m.type === 'pairfail') {
                fail('WhatsApp did not give a pairing code. Try again later.');
            }
        });

        child.on('error', () => {});
        child.on('exit', () => {
            if (state.stopped || running.get(clone.slot) !== state) return;
            clearTimeout(state.timer);
            if (isNew) return fail('it stopped before linking (check the Session ID).');
            state.status = 'offline';
            if (state.tries >= 5) return;
            state.timer = setTimeout(() => start(clone, notify, false, state.tries + 1),
                Math.min(5000 * 2 ** state.tries, 60000));
        });
    }

    function add(type, value, notify) {
        const list = load();
        if (list.length >= MAX_CLONES) return { error: `Maximum of ${MAX_CLONES} clones reached. Remove one with .delbot <number>.` };
        const clone = { type, createdAt: Date.now() };
        if (type === 'pair') {
            clone.number = String(value || '').replace(/\D/g, '');
            if (!/^[1-9]\d{7,14}$/.test(clone.number)) return { error: 'Use the full number with country code, e.g. .botclone 254712345678' };
            if (clone.number === opts.mainNumber?.()) return { error: 'That is the main bot\'s own number.' };
            if (list.some((c) => c.number === clone.number)) return { error: 'That number is already cloned.' };
        } else {
            clone.sessionId = String(value || '').trim();
            if (!SESSION_RE.test(clone.sessionId)) return { error: 'Invalid Session ID. It starts with TEDDY-XMD~' };
            if (clone.sessionId === String(process.env.SESSION_ID || '').trim()
                || list.some((c) => c.sessionId === clone.sessionId)) return { error: 'That session is already running.' };
        }
        clone.slot = [1, 2, 3, 4, 5].find((n) => !list.some((c) => c.slot === n));
        fs.rmSync(dirOf(clone.slot), { recursive: true, force: true });
        save([...list, clone]);
        start(clone, notify, true);
        return { clone };
    }

    const listClones = () => load().map((c) => ({
        slot: c.slot, type: c.type, number: c.number || null,
        status: running.get(c.slot)?.status || 'offline',
    }));

    // Called once after the main bot connects.
    function restoreAll() {
        if (restored) return;
        restored = true;
        for (const c of load().slice(0, MAX_CLONES)) {
            // A pairing clone whose session files are gone (e.g. Heroku restart) cannot resume.
            if (c.type === 'pair' && !hasCreds(c.slot)) continue;
            start(c);
        }
    }

    function stopAll() {
        for (const s of running.values()) {
            s.stopped = true;
            clearTimeout(s.timer);
            s.child?.kill('SIGTERM');
        }
        running.clear();
    }

    return { add, remove, list: listClones, restoreAll, stopAll, MAX_CLONES };
}

const mainNumber = () => String(global.currentSock?.user?.id || '').split(':')[0].split('@')[0];
module.exports = { ...createManager({ mainNumber }), createManager, MAX_CLONES };
