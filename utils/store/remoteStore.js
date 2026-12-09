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
 *   MONGO_URL      -> MongoDB
 *   POSTGRES_URL   -> PostgreSQL
 *   DB_URL         -> SQLite file *path* (no remote mirroring; local only)
 *   (nothing)      -> local only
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

function createPostgresAdapter(url) {
    let Pool = null;
    let pool = null;
    let available = false;
    let lastError = null;
    const botId = () => global.__REMOTE_BOT_ID__ || 'default';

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
                // Heroku Postgres requires TLS. Heroku does not provide a CA
                // bundle to the bot process, so accept the provider certificate.
                pool = new Pool({
                    connectionString: url,
                    ssl: { rejectUnauthorized: false },
                    connectionTimeoutMillis: DEFAULT_TIMEOUT_MS,
                    max: 4,
                });
                await pool.query(SCHEMA);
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
            return { configured: true, available, name: 'postgres', lastError };
        },

        async close() {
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

/**
 * Pick a backend from the environment. Safe to call more than once; the first
 * successful init is cached.
 *
 * DB_URL is a *path* to a SQLite file, which is the local store already, so it
 * intentionally does not create a remote adapter.
 */
async function initRemoteStore() {
    if (activeAdapter) return activeAdapter;

    const mongoUrl = process.env.MONGO_URL || process.env.MONGODB_URI || '';
    const postgresUrl = process.env.POSTGRES_URL || '';
    const databaseUrl = process.env.DATABASE_URL || '';
    const herokuPostgresUrl = Object.keys(process.env)
        .filter((key) => /^HEROKU_POSTGRESQL_.+_URL$/i.test(key))
        .map((key) => process.env[key])
        .find((value) => /^postgres(ql)?:\/\//i.test(String(value || ''))) || '';

    const candidates = [];
    if (mongoUrl) candidates.push(['mongo', mongoUrl]);
    if (postgresUrl) candidates.push(['postgres', postgresUrl]);
    // Heroku normally exposes DATABASE_URL; older apps may expose the
    // attachment-specific HEROKU_POSTGRESQL_*_URL variable instead.
    const selectedPostgresUrl = postgresUrl || databaseUrl || herokuPostgresUrl;
    if (!postgresUrl && !mongoUrl && /^postgres(ql)?:\/\//i.test(selectedPostgresUrl)) {
        candidates.push(['postgres', selectedPostgresUrl]);
    }
    if (!mongoUrl && /^mongodb(\+srv)?:\/\//i.test(databaseUrl)) {
        candidates.push(['mongo', databaseUrl]);
    }

    for (const [kind, url] of candidates) {
        const adapter = kind === 'mongo' ? createMongoAdapter(url) : createPostgresAdapter(url);
        const ok = await adapter.init();
        if (ok) {
            activeAdapter = adapter;
            return activeAdapter;
        }
        // Remember the failure so /health can report it, then try the next one.
        activeAdapter = adapter;
        break;
    }

    if (!activeAdapter) activeAdapter = createLocalAdapter();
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

/**
 * Every mirror call in database.js funnels through here.
 * Returns false when there is nothing configured, so the caller can skip work.
 */
function mirror(method, ...args) {
    const adapter = getRemoteStore();
    if (!adapter.getStatus().available) return false;

    const run = (promiseFactory) => {
        Promise.resolve()
            .then(promiseFactory)
            .catch(() => { /* the queue in database.js owns retries */ });
        return true;
    };

    switch (method) {
        case 'mirrorBotSetting':
            return run(() => adapter.put(NS.botSetting, String(args[0]), args[1]));
        case 'mirrorGroupSettings':
            return run(() => adapter.put(NS.groupSettings, String(args[0]), args[1]));
        case 'mirrorGroupStat':
            return run(() => adapter.put(NS.groupStat, compositeKey(args[0], args[1]), args[2]));
        case 'mirrorUser':
            return run(() => adapter.put(NS.user, String(args[0]), args[1]));
        case 'mirrorWarning':
            return run(() => adapter.put(NS.warning, compositeKey(args[0], args[1]), args[2]));
        case 'mirrorModerator':
            return run(() => adapter.put(NS.moderator, String(args[0]), Boolean(args[1])));
        case 'mirrorMutedUser':
            return run(() => adapter.put(NS.mutedUser, compositeKey(args[0], args[1]), Boolean(args[2])));
        case 'mirrorKV':
            return run(() => adapter.put(`${NS.kv}:${args[0]}`, String(args[1]), args[2]));
        case 'deleteKV':
            return run(() => adapter.del(`${NS.kv}:${args[0]}`, String(args[1])));
        case 'mirrorAntideleteMessage':
            return run(() => adapter.put(NS.antideleteMessage, compositeKey(args[0], args[1]), {
                payload: args[2],
                storedAt: args[3],
            }));
        case 'deleteAntideleteMessage':
            return run(() => adapter.del(NS.antideleteMessage, compositeKey(args[0], args[1])));
        case 'mirrorAntideleteStatus':
            return run(() => adapter.put(NS.antideleteStatus, String(args[0]), {
                payload: args[1],
                storedAt: args[2],
            }));
        case 'deleteAntideleteStatus':
            return run(() => adapter.del(NS.antideleteStatus, String(args[0])));
        case 'mirrorLidMap':
            return run(() => adapter.put(NS.lidMap, compositeKey(args[0], args[1]), {
                value: args[2],
                updatedAt: args[3],
            }));
        case 'mirrorProfile':
            return run(() => adapter.put(NS.profile, compositeKey(args[0], args[1]), args[2]));
        default:
            return false;
    }
}

module.exports = {
    NS,
    KIND_NAMESPACE,
    namespaceFor,
    initRemoteStore,
    getRemoteStore,
    getRemoteStatus,
    mirror,
    createPostgresAdapter,
    createMongoAdapter,
    createLocalAdapter,
    serialise,
    deserialise,
    compositeKey,
};
