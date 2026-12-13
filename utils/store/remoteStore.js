'use strict';

/**
 * Remote bot-data mirror.
 *
 * SQLite is always the live store. This module adds an *optional* remote copy of
 * the same data, selected by environment URL, so a panel restart never loses
 * settings and several bots can share one database.
 *
 * Selection order (first configured URL wins):
 *
 *   POSTGRES_URL / DATABASE_URL / HEROKU_POSTGRESQL_*_URL -> PostgreSQL (primary)
 *   MONGO_URL / MONGODB_URI                               -> MongoDB
 *   DB_URL         -> SQLite file *path* (no remote mirroring; local only)
 *   (nothing)      -> SQLite only
 *
 * PostgreSQL is the primary database. SQLite stays as the local cache and as
 * the automatic fallback: if PostgreSQL is unreachable the bot keeps running on
 * SQLite, failed writes are queued, and a background health check reconnects
 * and replays them as soon as PostgreSQL is back.
 *
 * Every backend implements the same adapter interface, so the rest of the bot
 * never learns which one is active:
 *
 *   init()  getStatus()  close()
 *   put(namespace, key, value)      del(namespace, key)
 *   clearNamespace(namespace)       all(namespace)
 *   clearKind(kind)                 restoreIntoLocal(handler)
 *
 * Storage is one key-value table per backend. That is deliberate: bot settings,
 * group settings, warnings, moderators, mutes, profiles and caches are all
 * "namespace + key -> JSON", so a single table covers every mirror call and no
 * schema migration is needed when a new feature appears.
 */

const DEFAULT_TIMEOUT_MS = Number(process.env.REMOTE_STORE_TIMEOUT_MS) || 10000;

// database.js addresses namespaces by kebab-case "kind" in clearRemoteData(),
// while mirror calls use the camelCase names below. This bridges the two.
const KIND_NAMESPACE = {
    'bot-setting': 'bot_settings',
    'group-settings': 'group_settings',
    'group-stat': 'group_stats',
    'user': 'users',
    'warning': 'warnings',
    'moderator': 'moderators',
    'muted-user': 'muted_users',
    'kv': 'kv',
    'antidelete-message': 'antidelete_messages',
    'antidelete-status': 'antidelete_statuses',
    'chat-profile': 'profiles',
    'lid-map': 'lid_maps',
};

// Resolve a kind name (kebab or camel) to the namespace it lives in.
function namespaceFor(kind) {
    if (!kind) return kind;
    if (KIND_NAMESPACE[kind]) return KIND_NAMESPACE[kind];
    if (NS[kind]) return NS[kind];
    return kind;
}

// Namespaces used by the mirror calls in database.js.
const NS = {
    botSetting: 'bot_settings',
    groupSettings: 'group_settings',
    groupStat: 'group_stats',
    user: 'users',
    warning: 'warnings',
    moderator: 'moderators',
    mutedUser: 'muted_users',
    kv: 'kv',
    antideleteMessage: 'antidelete_messages',
    antideleteStatus: 'antidelete_statuses',
    lidMap: 'lid_maps',
    profile: 'profiles',
};

// ─────────────────────────────────────────────────────────────────────────────
// Shared helpers
// ─────────────────────────────────────────────────────────────────────────────

function serialise(value) {
    if (value === undefined) return null;
    try {
        return JSON.stringify(value);
    } catch (_) {
        return null;
    }
}

function deserialise(text) {
    if (text === null || text === undefined) return null;
    if (typeof text !== 'string') return text;
    try {
        return JSON.parse(text);
    } catch (_) {
        return text;
    }
}

// A unique index for the kind of record "warnings" stores (one row per user in
// a group), so callers can address it as a single key.
function compositeKey(...parts) {
    return parts.map((part) => String(part ?? '')).join('\u0001');
}

// ─────────────────────────────────────────────────────────────────────────────
// No-op adapter — used when no remote URL is configured
// ─────────────────────────────────────────────────────────────────────────────

function createLocalAdapter() {
    return {
        name: 'local',
        async init() { return true; },
        getStatus() {
            return { configured: false, available: false, name: 'local', lastError: null };
        },
        async close() {},
        async put() { return true; },
        async del() { return true; },
        async clearNamespace() { return true; },
        async all() { return []; },
        async clearKind() { return { ok: true, deleted: 0 }; },
        async restoreIntoLocal() { return { restored: 0, skipped: 'local-only' }; },
    };
}

// ─────────────────────────────────────────────────────────────────────────────
// PostgreSQL
// ─────────────────────────────────────────────────────────────────────────────

const HEALTH_CHECK_MS = Number(process.env.REMOTE_STORE_HEALTH_MS) || 20000;

// Colored console line in the same "[ DB ]" style the startup report uses.
function dbLog(message, color = 'cyan') {
    const codes = { green: 32, yellow: 33, red: 31, cyan: 36, gray: 90 };
    const code = codes[color] || 36;
    console.log(`\x1b[34m\x1b[1m[ TEDDYX ULTRA ]\x1b[0m \x1b[${code}m${message}\x1b[0m`);
}

// Never put the connection string (it holds the password) in a message.
function describeError(error) {
    const message = String(error?.message || error || 'connection failed').replace(/\s+/g, ' ').trim();
    const code = error?.code && !message.includes(error.code) ? `${error.code}: ` : '';
    return `${code}${message}`.slice(0, 200);
}

// TLS first (Heroku/Render/Neon/Supabase require it), then plain TCP for local
// or self-hosted servers that do not speak TLS.
function postgresSslAttempts(url) {
    const raw = String(url || '');
    let host = '';
    try { host = new URL(raw).hostname; } catch (_) { /* keep empty */ }
    const isLocal = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host);
    const forcedOff = /[?&]sslmode=disable/i.test(raw)
        || /^(disable|off|false|0)$/i.test(String(process.env.PGSSLMODE || process.env.DATABASE_SSL || ''));
    if (forcedOff || isLocal) return [false];
    return [{ rejectUnauthorized: false }, false];
}

function createPostgresAdapter(url) {
    let Pool = null;
    let pool = null;
    let available = false;
    let lastError = null;
    let monitor = null;
    let checking = false;
    let checkScheduled = false;
    let handlers = {};
    const botId = () => global.__REMOTE_BOT_ID__ || 'default';
    // We choose TLS ourselves (see postgresSslAttempts); a sslmode in the URL
    // would override that choice inside pg.
    const cleanUrl = String(url).replace(/([?&])sslmode=[^&]*&?/i, '$1').replace(/[?&]$/, '');

    const SCHEMA = `
        CREATE TABLE IF NOT EXISTS bot_data (
            bot_id     TEXT        NOT NULL,
            namespace  TEXT        NOT NULL,
            key        TEXT        NOT NULL,
            value      TEXT,
            updated_at BIGINT      NOT NULL,
            PRIMARY KEY (bot_id, namespace, key)
        );
        CREATE INDEX IF NOT EXISTS bot_data_namespace_idx ON bot_data (bot_id, namespace);
    `;

    async function connect() {
        let failure = null;
        for (const ssl of postgresSslAttempts(url)) {
            const candidate = new Pool({
                connectionString: cleanUrl,
                ...(ssl ? { ssl } : {}),
                connectionTimeoutMillis: DEFAULT_TIMEOUT_MS,
                query_timeout: DEFAULT_TIMEOUT_MS,
                idleTimeoutMillis: 30000,
                keepAlive: true,
                max: 4,
            });
            // An idle client dying (server restart, network drop) emits 'error' on
            // the pool; unhandled, it would crash the whole bot.
            candidate.on('error', (error) => {
                lastError = describeError(error);
                scheduleCheck();
            });
            try {
                await candidate.query(SCHEMA);
                pool = candidate;
                return;
            } catch (error) {
                failure = error;
                try { await candidate.end(); } catch (_) { /* ignore */ }
                // Only retry without TLS when the server says it has none.
                if (!/ssl|tls/i.test(String(error?.message || ''))) break;
            }
        }
        throw failure || new Error('connection failed');
    }

    function emit(event, detail) {
        try { handlers[event]?.(detail); } catch (_) { /* a listener must never break the adapter */ }
    }

    // One health probe: flips availability and announces every transition.
    async function check() {
        if (checking || !Pool) return available;
        checking = true;
        try {
            if (!pool) await connect();
            else await pool.query(available ? 'SELECT 1' : SCHEMA);
            if (!available) {
                available = true;
                lastError = null;
                emit('restored');
            }
        } catch (error) {
            lastError = describeError(error);
            if (available) {
                available = false;
                emit('lost', lastError);
            }
        } finally {
            checking = false;
        }
        return available;
    }

    function scheduleCheck() {
        if (checkScheduled) return;
        checkScheduled = true;
        const timer = setTimeout(() => { checkScheduled = false; void check(); }, 250);
        timer.unref?.();
    }

    return {
        name: 'postgres',

        async init() {
            try {
                ({ Pool } = require('pg'));
            } catch (_) {
                lastError = "the 'pg' package is not installed";
                return false;
            }
            try {
                await connect();
                available = true;
                lastError = null;
                return true;
            } catch (error) {
                lastError = describeError(error);
                available = false;
                return false;
            }
        },

        subscribe(next) { handlers = next || {}; },

        // Keep probing. While PostgreSQL is down this is what notices it is back
        // (also when it was already down at boot and the bot started on SQLite).
        startMonitor(intervalMs = HEALTH_CHECK_MS) {
            if (monitor) clearInterval(monitor);
            monitor = setInterval(() => { void check(); }, intervalMs);
            monitor.unref?.();
        },

        // A failed write is the earliest sign of a dropped connection.
        noteFailure(error) {
            lastError = describeError(error);
            scheduleCheck();
        },

        getStatus() {
            return { configured: true, available, name: 'postgres', lastError };
        },

        async close() {
            if (monitor) clearInterval(monitor);
            monitor = null;
            try { await pool?.end(); } catch (_) {}
            pool = null;
            available = false;
        },

        async put(namespace, key, value) {
            if (!available) return false;
            await pool.query(
                `INSERT INTO bot_data (bot_id, namespace, key, value, updated_at)
                 VALUES ($1, $2, $3, $4, $5)
                 ON CONFLICT (bot_id, namespace, key)
                 DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
                [botId(), namespace, key, serialise(value), Date.now()],
            );
            return true;
        },

        async del(namespace, key) {
            if (!available) return false;
            const result = await pool.query(
                'DELETE FROM bot_data WHERE bot_id = $1 AND namespace = $2 AND key = $3',
                [botId(), namespace, key],
            );
            return { ok: true, deleted: result.rowCount || 0 };
        },

        async clearNamespace(namespace) {
            if (!available) return false;
            const result = await pool.query(
                'DELETE FROM bot_data WHERE bot_id = $1 AND namespace = $2',
                [botId(), namespace],
            );
            return { ok: true, deleted: result.rowCount || 0 };
        },

        async clearKind(kind) {
            const namespace = namespaceFor(kind);
            if (!available) return { ok: false, deleted: 0 };
            const result = await pool.query(
                'DELETE FROM bot_data WHERE bot_id = $1 AND namespace = $2',
                [botId(), namespace],
            );
            return { ok: true, deleted: result.rowCount || 0 };
        },

        async all(namespace) {
            if (!available) return [];
            const query = namespace
                ? ['SELECT namespace, key, value FROM bot_data WHERE bot_id = $1 AND namespace = $2', [botId(), namespace]]
                : ['SELECT namespace, key, value FROM bot_data WHERE bot_id = $1', [botId()]];
            const result = await pool.query(query[0], query[1]);
            return result.rows.map((row) => ({
                namespace: row.namespace,
                key: row.key,
                value: deserialise(row.value),
            }));
        },

        async restoreIntoLocal(handler) {
            const rows = await this.all();
            let restored = 0;
            for (const row of rows) {
                try {
                    await handler(row.namespace, row.key, row.value);
                    restored += 1;
                } catch (_) { /* keep going */ }
            }
            return { restored };
        },
    };
}

// ─────────────────────────────────────────────────────────────────────────────
// MongoDB
// ─────────────────────────────────────────────────────────────────────────────

function createMongoAdapter(url) {
    let MongoClient = null;
    let client = null;
    let collection = null;
    let available = false;
    let lastError = null;
    const botId = () => global.__REMOTE_BOT_ID__ || 'default';

    return {
        name: 'mongo',

        async init() {
            try {
                ({ MongoClient } = require('mongodb'));
            } catch (_) {
                lastError = "the 'mongodb' package is not installed";
                return false;
            }
            try {
                client = new MongoClient(url, { serverSelectionTimeoutMS: DEFAULT_TIMEOUT_MS });
                await client.connect();
                const db = client.db();
                collection = db.collection('bot_data');
                await collection.createIndex({ bot_id: 1, namespace: 1, key: 1 }, { unique: true });
                available = true;
                lastError = null;
                return true;
            } catch (error) {
                lastError = error?.message || 'connection failed';
                available = false;
                return false;
            }
        },

        getStatus() {
            return { configured: true, available, name: 'mongo', lastError };
        },

        async close() {
            try { await client?.close(); } catch (_) {}
            client = null;
            collection = null;
            available = false;
        },

        async put(namespace, key, value) {
            if (!available) return false;
            await collection.updateOne(
                { bot_id: botId(), namespace, key },
                { $set: { value: serialise(value), updated_at: Date.now() } },
                { upsert: true },
            );
            return true;
        },

        async del(namespace, key) {
            if (!available) return { ok: false, deleted: 0 };
            const result = await collection.deleteOne({ bot_id: botId(), namespace, key });
            return { ok: true, deleted: result.deletedCount || 0 };
        },

        async clearNamespace(namespace) {
            if (!available) return { ok: false, deleted: 0 };
            const result = await collection.deleteMany({ bot_id: botId(), namespace });
            return { ok: true, deleted: result.deletedCount || 0 };
        },

        async clearKind(kind) {
            return this.clearNamespace(namespaceFor(kind));
        },

        async all(namespace) {
            if (!available) return [];
            const filter = namespace
                ? { bot_id: botId(), namespace }
                : { bot_id: botId() };
            const rows = await collection.find(filter).toArray();
            return rows.map((row) => ({
                namespace: row.namespace,
                key: row.key,
                value: deserialise(row.value),
            }));
        },

        async restoreIntoLocal(handler) {
            const rows = await this.all();
            let restored = 0;
            for (const row of rows) {
                try {
                    await handler(row.namespace, row.key, row.value);
                    restored += 1;
                } catch (_) { /* keep going */ }
            }
            return { restored };
        },
    };
}

// ─────────────────────────────────────────────────────────────────────────────
// Selection
// ─────────────────────────────────────────────────────────────────────────────

let activeAdapter = null;

// database.js registers these: failed writes go to its persistent retry queue,
// and a reconnect triggers a flush of that queue.
const hooks = { onFailure: null, onLost: null, onRestored: null };

function setHooks(next = {}) {
    Object.assign(hooks, next);
}

const labelFor = (name) => (name === 'postgres' ? 'PostgreSQL' : name === 'mongo' ? 'MongoDB' : name);

/**
 * Pick a backend from the environment. Safe to call more than once; the first
 * call is cached.
 *
 * PostgreSQL is the primary database, so a Postgres URL always wins over Mongo.
 * If it cannot connect the adapter is still kept (status: unavailable) and its
 * health monitor keeps retrying; the bot runs on SQLite in the meantime.
 *
 * DB_URL is a *path* to a SQLite file, which is the local store already, so it
 * intentionally does not create a remote adapter.
 */
async function initRemoteStore() {
    if (activeAdapter) return activeAdapter;

    const mongoUrl = process.env.MONGO_URL || process.env.MONGODB_URI || '';
    const databaseUrl = process.env.DATABASE_URL || '';
    const isPostgresUrl = (value) => /^postgres(ql)?:\/\//i.test(String(value || ''));
    const herokuPostgresUrl = Object.keys(process.env)
        .filter((key) => /^HEROKU_POSTGRESQL_.+_URL$/i.test(key))
        .map((key) => process.env[key])
        .find(isPostgresUrl) || '';
    // POSTGRES_URL, then the standard DATABASE_URL that Heroku/Render set, then
    // the attachment-specific Heroku variable used by older apps.
    const postgresUrl = [process.env.POSTGRES_URL, databaseUrl, herokuPostgresUrl].find(isPostgresUrl) || '';

    let adapter = null;
    if (postgresUrl) adapter = createPostgresAdapter(postgresUrl);
    else if (mongoUrl) adapter = createMongoAdapter(mongoUrl);
    else if (/^mongodb(\+srv)?:\/\//i.test(databaseUrl)) adapter = createMongoAdapter(databaseUrl);

    if (!adapter) {
        activeAdapter = createLocalAdapter();
        return activeAdapter;
    }

    await adapter.init();
    activeAdapter = adapter;

    // Announce later connection changes on the console, and let database.js
    // react (replay queued writes). Only the Postgres adapter emits these.
    adapter.subscribe?.({
        lost: (reason) => {
            dbLog(`[ DB ] ⚠️  ${labelFor(adapter.name)} connection lost (${reason}) — running on SQLite fallback, changes are queued.`, 'yellow');
            try { hooks.onLost?.(reason); } catch (_) {}
        },
        restored: () => {
            dbLog(`[ DB ] ✅ ${labelFor(adapter.name)} reconnected — syncing queued changes.`, 'green');
            try { hooks.onRestored?.(); } catch (_) {}
        },
    });
    adapter.startMonitor?.();
    return activeAdapter;
}

function getRemoteStore() {
    return activeAdapter || createLocalAdapter();
}

function getRemoteStatus() {
    return getRemoteStore().getStatus();
}

// ─────────────────────────────────────────────────────────────────────────────
// Mirror dispatch — maps the method names used by database.js onto the adapter
// ─────────────────────────────────────────────────────────────────────────────

// Build the adapter call for one mirror method. Returns null for a method this
// module does not know. The returned function is lazy: arguments are read only
// when it runs, so it is safe to call with placeholders just to test support.
function buildOperation(adapter, method, args) {
    switch (method) {
        case 'mirrorBotSetting':
            return () => adapter.put(NS.botSetting, String(args[0]), args[1]);
        case 'mirrorGroupSettings':
            return () => adapter.put(NS.groupSettings, String(args[0]), args[1]);
        case 'mirrorGroupStat':
            return () => adapter.put(NS.groupStat, compositeKey(args[0], args[1]), args[2]);
        case 'mirrorUser':
            return () => adapter.put(NS.user, String(args[0]), args[1]);
        case 'mirrorWarning':
            return () => adapter.put(NS.warning, compositeKey(args[0], args[1]), args[2]);
        case 'mirrorModerator':
            return () => adapter.put(NS.moderator, String(args[0]), Boolean(args[1]));
        case 'mirrorMutedUser':
            return () => adapter.put(NS.mutedUser, compositeKey(args[0], args[1]), Boolean(args[2]));
        case 'mirrorKV':
            return () => adapter.put(`${NS.kv}:${args[0]}`, String(args[1]), args[2]);
        case 'deleteKV':
            return () => adapter.del(`${NS.kv}:${args[0]}`, String(args[1]));
        case 'mirrorAntideleteMessage':
            return () => adapter.put(NS.antideleteMessage, compositeKey(args[0], args[1]), {
                payload: args[2],
                storedAt: args[3],
            });
        case 'deleteAntideleteMessage':
            return () => adapter.del(NS.antideleteMessage, compositeKey(args[0], args[1]));
        case 'mirrorAntideleteStatus':
            return () => adapter.put(NS.antideleteStatus, String(args[0]), {
                payload: args[1],
                storedAt: args[2],
            });
        case 'deleteAntideleteStatus':
            return () => adapter.del(NS.antideleteStatus, String(args[0]));
        case 'mirrorLidMap':
            return () => adapter.put(NS.lidMap, compositeKey(args[0], args[1]), {
                value: args[2],
                updatedAt: args[3],
            });
        case 'mirrorProfile':
            return () => adapter.put(NS.profile, compositeKey(args[0], args[1]), args[2]);
        default:
            return null;
    }
}

function supports(method) {
    return buildOperation(null, method, []) !== null;
}

/**
 * Run one mirror operation and wait for it. Throws when the backend is down or
 * the write fails, so callers (the retry queue) can tell success from failure.
 */
async function apply(method, args) {
    const adapter = getRemoteStore();
    const status = adapter.getStatus();
    if (!status.configured) return false;
    if (!status.available) throw new Error('adapter-unavailable');
    const operation = buildOperation(adapter, method, args);
    if (!operation) return false;
    const result = await operation();
    if (result === false || result === null) throw new Error('remote-operation-failed');
    return result;
}

/**
 * Every mirror call in database.js funnels through here (fire-and-forget).
 * Returns false when nothing is configured, so the caller can skip work.
 * A write that cannot be delivered is handed to the failure hook, which parks
 * it in the persistent retry queue instead of dropping it.
 */
function mirror(method, ...args) {
    const adapter = getRemoteStore();
    const status = adapter.getStatus();
    if (!status.configured) return false;
    if (!supports(method)) return false;

    const fail = (reason) => {
        try { hooks.onFailure?.(adapter.name, method, args, reason); } catch (_) {}
    };

    if (!status.available) {
        fail('adapter-unavailable');
        return false;
    }

    Promise.resolve()
        .then(() => apply(method, args))
        .catch((error) => {
            adapter.noteFailure?.(error);
            fail(error?.message || 'remote-operation-error');
        });
    return true;
}

module.exports = {
    NS,
    KIND_NAMESPACE,
    namespaceFor,
    initRemoteStore,
    getRemoteStore,
    getRemoteStatus,
    mirror,
    apply,
    supports,
    setHooks,
    createPostgresAdapter,
    createMongoAdapter,
    createLocalAdapter,
    serialise,
    deserialise,
    compositeKey,
};
