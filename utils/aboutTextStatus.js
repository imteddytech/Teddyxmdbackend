/**
 * about — the note under your name (WhatsApp Web calls it "About").
 *
 *   .about                 → read the current note back
 *   .about Free to chat    → set it (defaults to 24 hours)
 *   .about Free to chat 8h → set it with a custom duration
 *   .about clear           → remove it
 *
 * ── Why the first version did nothing ──────────────────────────────────────
 *
 * Field result 2026-12-03: the write "succeeded" but the phone showed no
 * change. Cause: WhatsApp redesigned About in November 2025. It is now a
 * temporary note, 50 characters, with a duration and expiry, written through
 * a GraphQL `w:mex` mutation:
 *
 *   mutation : xwa2_update_text_status
 *   query_id : 9152604461510864
 *   input    : { text, emoji?, ephemeral_duration_sec }
 *
 * The old path — `<iq xmlns="status"><status>…</status></iq>`, which is what
 * `sock.updateProfileStatus()` still sends — writes a legacy slot that the
 * redesigned UI does not render. The server accepts it, so it looks like it
 * worked, and nothing appears on the phone.
 *
 * Verified against three independent sources:
 *   - whatsmeow `user.go`: mutationUpdateTextStatus = "9152604461510864"
 *   - whatsmeow `types/user.go`: SetStatusInput{ text, emoji, duration }
 *   - Baileys PR #2798: same query id, path xwa2_update_text_status
 *
 * ── Two rules learned from those sources ───────────────────────────────────
 *
 * 1. `ephemeral_duration_sec: 0` is REJECTED (400) when setting a status.
 *    It is only valid when clearing. So a set always carries a real
 *    duration; 0 is sent only for `clear`.
 * 2. The mex mutation is the primary write. The legacy stanza is a
 *    best-effort secondary for old clients and its failure is not fatal.
 *
 * ── Read-back ─────────────────────────────────────────────────────────────
 *
 * The note is read with a USync `text_status` protocol against the
 * DEVICE-FREE jid. Passing `sock.user.id` raw (which carries `:20`) makes
 * USync miss and look like the write failed — that cost a debugging round
 * on 2026-12-03, hence the normalisation and the explicit log line.
 *
 * Every write is read back and compared. No reply claims success without a
 * matching read.
 */

const { jidNormalizedUser } = (() => {
    try {
        const sdk = require('@whiskeysockets/baileys');
        if (typeof sdk.jidNormalizedUser === 'function') return sdk;
    } catch {
        /* fall through */
    }
    return {
        jidNormalizedUser: (jid) => {
            const raw = String(jid || '');
            const at = raw.indexOf('@');
            if (at === -1) return raw.split(':')[0];
            return `${raw.slice(0, at).split(':')[0]}${raw.slice(at)}`;
        },
    };
})();

/** GraphQL mutation id for the redesigned About note. Rotates server-side. */
const UPDATE_TEXT_STATUS_QUERY_ID = '9152604461510864';
const UPDATE_TEXT_STATUS_PATH = 'xwa2_update_text_status';

/** The redesigned About is 50 characters, not the legacy 139. */
const MAX_LEN = 50;
const DEFAULT_DURATION_SEC = 86400; // 24 hours

const TAG = '[ ABOUT ]';

function log(line) {
    try {
        console.log(`${TAG} ${line}`);
    } catch {
        /* console unavailable */
    }
}

function show(value) {
    try {
        return JSON.stringify(value);
    } catch {
        return String(value);
    }
}

const plain = (text) => String(text || '').replace(/[\u0001-\u001f]/g, '');

/** Our own JID, device suffix stripped. Never pass sock.user.id raw. */
function selfJid(sock) {
    const raw = sock?.user?.id || sock?.user?.jid;
    if (!raw) return null;
    try {
        return jidNormalizedUser(raw);
    } catch {
        return String(raw).split(':')[0];
    }
}

/**
 * Parse a trailing duration token: 30m, 8h, 1d, 2d, 1w. Returns seconds and
 * the remaining text, or null when no token is present.
 */
function parseDuration(input) {
    const match = String(input)
        .match(/(?:^|\s)(\d+)\s*(m|min|mins|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)$/i);
    if (!match) return null;

    const amount = Number(match[1]);
    const unit = match[2].toLowerCase();
    const perUnit = unit.startsWith('m')
        ? 60
        : unit.startsWith('h')
          ? 3600
          : unit.startsWith('d')
            ? 86400
            : 604800;

    const seconds = amount * perUnit;
    return {
        seconds,
        text: String(input).slice(0, match.index).trim(),
        label: `${amount}${unit[0]}`,
    };
}

function humanDuration(seconds) {
    if (!seconds) return 'permanent';
    if (seconds >= 604800 && seconds % 604800 === 0) return `${seconds / 604800} week(s)`;
    if (seconds >= 86400 && seconds % 86400 === 0) return `${seconds / 86400} day(s)`;
    if (seconds >= 3600 && seconds % 3600 === 0) return `${seconds / 3600} hour(s)`;
    if (seconds % 60 === 0) return `${seconds / 60} minute(s)`;
    return `${seconds}s`;
}

/** Build the GraphQL input. `0` is only ever sent when clearing. */
function buildInput(text, seconds) {
    const trimmed = text && text.trim().length > 0 ? text : null;
    const isClearing = !trimmed;

    return {
        text: trimmed,
        ephemeral_duration_sec: isClearing ? 0 : seconds || DEFAULT_DURATION_SEC,
    };
}

/**
 * Write through the mex mutation.
 *
 * ── Success is strict on purpose ──────────────────────────────────────────
 *
 * An earlier version only threw when `parsed.errors` was populated. Every
 * other unrecognised shape — no <result>, no `data`, an undefined data path,
 * non-JSON bytes — fell through to a return and was reported as success.
 *
 * That is the .favchat failure mode again: a write that cannot tell success
 * from failure. It matters most for AutoBio, whose failure counter would
 * never fire against a stale query id.
 *
 * So this throws unless the response actually carries the mutation's data
 * path. The rule matches what the SDK's own `executeWMexQuery` does — it
 * throws "unexpected response structure" when the path is absent.
 *
 * Thrown errors carry `code` so callers can tell the cases apart:
 *   'rejected'   — GraphQL returned errors[]; the server said no
 *   'unverified' — the response did not prove anything
 */
class AboutWriteError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'AboutWriteError';
        this.code = code;
    }
}

async function writeTextStatus(sock, input) {
    const result = await sock.query({
        tag: 'iq',
        attrs: {
            id: sock.generateMessageTag(),
            type: 'get',
            to: 's.whatsapp.net',
            xmlns: 'w:mex',
        },
        content: [
            {
                tag: 'query',
                attrs: { query_id: UPDATE_TEXT_STATUS_QUERY_ID },
                content: Buffer.from(JSON.stringify({ variables: { input } }), 'utf-8'),
            },
        ],
    });

    const resultNode = findChild(result, 'result');
    if (!resultNode) {
        throw new AboutWriteError(
            'no <result> in the response — the query id may have rotated',
            'unverified',
        );
    }

    let parsed;
    try {
        parsed = JSON.parse(resultNode.content.toString());
    } catch {
        throw new AboutWriteError(
            'the response was not JSON — the query id may have rotated',
            'unverified',
        );
    }

    if (parsed?.errors?.length) {
        const first = parsed.errors[0];
        const detail =
            first?.message ||
            first?.extensions?.error_code ||
            first?.extensions?.error_message ||
            'GraphQL rejected the mutation';
        throw new AboutWriteError(String(detail), 'rejected');
    }

    // The mutation's own data path must be present. Anything else proves
    // nothing, and "proves nothing" is not success.
    const payload = parsed?.data?.[UPDATE_TEXT_STATUS_PATH];
    if (payload === undefined || payload === null) {
        throw new AboutWriteError(
            `the response did not include ${UPDATE_TEXT_STATUS_PATH} — ` +
                'the query id may have rotated',
            'unverified',
        );
    }

    return { data: payload, queryId: UPDATE_TEXT_STATUS_QUERY_ID };
}

function findChild(node, tag) {
    if (!node || typeof node !== 'object') return null;
    if (node.tag === tag) return node;
    const content = node.content;
    if (Array.isArray(content)) {
        for (const child of content) {
            const found = findChild(child, tag);
            if (found) return found;
        }
    }
    return null;
}

/**
 * Read the note back with USync text_status. Returns { ok, text, emoji, … }.
 * Never throws.
 */
async function readBack(sock) {
    const jid = selfJid(sock);
    if (!jid) {
        log('no self JID — cannot read back');
        return { ok: false, reason: 'the socket has no user id yet' };
    }
    if (typeof sock?.executeUSyncQuery !== 'function') {
        log('socket has no executeUSyncQuery()');
        return { ok: false, reason: 'this build cannot run a USync query' };
    }

    try {
        const sdk = require('@whiskeysockets/baileys');
        const { USyncQuery, USyncUser } = sdk;

        const query = new USyncQuery();
        // The library ships USyncStatusProtocol but not text_status; inject it.
        query.protocols.push({
            name: 'text_status',
            getQueryElement: () => ({ tag: 'text_status', attrs: {} }),
            getUserElement: () => null,
            parser: (node) => {
                if (node?.tag !== 'text_status') return undefined;
                if (findChild(node, 'error')) return undefined;
                return {
                    text: node.attrs?.text,
                    emoji: findChild(node, 'emoji')?.attrs?.content,
                    ephemeralDurationSeconds: node.attrs?.ephemeral_duration_sec
                        ? Number(node.attrs.ephemeral_duration_sec)
                        : undefined,
                    lastUpdateTime: node.attrs?.last_update_time
                        ? new Date(Number(node.attrs.last_update_time) * 1000)
                        : undefined,
                };
            },
        });
        query.withUser(new USyncUser().withId(jid));

        const result = await sock.executeUSyncQuery(query);
        const entry = result?.list?.find((item) => item?.text_status !== undefined);
        const data = entry?.text_status;


        return {
            ok: true,
            text: data?.text || '',
            emoji: data?.emoji || '',
            duration: data?.ephemeralDurationSeconds,
            updatedAt: data?.lastUpdateTime,
        };
    } catch (err) {
        log(`read-back FAILED: ${err?.message || err}`);
        return { ok: false, reason: err?.message || 'read-back failed' };
    }
}

/**
 * Library, not a command. It lives outside `commands/` on purpose: the loader
 * registers every module it finds there, and `bio.js` owns the `bio` /
 * `autobio` / `about` / `setbio` / `setabout` names. A second command
 * claiming those names would make dispatch depend on directory scan order.
 *
 * What lives here is the About write mechanism itself: build the GraphQL
 * input, send the mutation, require its data path, read the note back.
 */

/** Read the live About: { ok, text, emoji, duration, updatedAt }. */
async function readAbout(sock) {
    return readBack(sock);
}

/**
 * Write the About and require the mutation's data path.
 * Throws AboutWriteError with `code` 'rejected' | 'unverified'.
 */
async function writeAbout(sock, text, seconds) {
    const input = buildInput(text, seconds);
    return writeTextStatus(sock, input);
}

module.exports = {
    readAbout,
    writeAbout,
    buildInput,
    writeTextStatus,
    AboutWriteError,
    UPDATE_TEXT_STATUS_QUERY_ID,
    UPDATE_TEXT_STATUS_PATH,
    MAX_LEN,
    DEFAULT_DURATION_SEC,
    parseDuration,
    humanDuration,
};
