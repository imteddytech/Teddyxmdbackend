/**
 * chatmute / chatunmute — app-state `regular_high.mute`, for the CHAT itself.
 *
 * Deliberately NOT called `.mute` / `.unmute`: those already exist in
 * `commands/admin/mute.js` and mean something completely different —
 *
 *   .mute   (admin/)      silences a group member, or locks the whole group
 *   .chatmute (this file) silences the chat in your own chat list (app state)
 *
 * ── Why the duration is mandatory ────────────────────────────────────────────
 *
 * WhatsApp's own dialog offers exactly three choices and no "OK" without one:
 *
 *     8 hours · 1 week · Always
 *
 * A silent default picks one of those on the user's behalf. Defaulting to 8
 * hours is the worst of the three: it expires while they are asleep and the
 * "mute" quietly stops working. So there is no default here — `.chatmute 8h`,
 * `.chatmute 1w` or `.chatmute always`, or the command explains and does nothing.
 *
 * ── What the payload actually is ─────────────────────────────────────────────
 *
 * Baileys does not convert anything. From src/Utils/chat-utils.ts:
 *
 *     if ('mute' in mod) {
 *         syncAction: { muteAction: {
 *             muted: !!mod.mute,
 *             muteEndTimestamp: mod.mute || undefined
 *         }}
 *     }
 *
 * `mod.mute` IS `muteEndTimestamp`: an ABSOLUTE epoch-milliseconds moment, not a
 * duration. The published docs say otherwise and show `mute: 8*60*60*1000`,
 * which sets the end time to 28800000 — 1 January 1970 — so the chat unmutes
 * instantly.
 *
 * The `|| undefined` also matters. It means:
 *
 *     mute: 0   -> muted: false            -> UNMUTES
 *     mute: -1  -> muted: true, ts = -1    -> muted forever
 *
 * So -1 is WhatsApp's own "Always" sentinel, and 0 is not "forever" — it is
 * unmute. Both are handled explicitly below rather than relied on.
 */

const { applyChatPatch, explain } = require('../../utils/appState/chatPatch');

// WhatsApp's sentinel for a mute with no end time.
const MUTE_FOREVER = -1;

const OFFSETS = {
    '8h': { ms: 8 * 60 * 60 * 1000, label: '8 hours' },
    '1d': { ms: 24 * 60 * 60 * 1000, label: '24 hours' },
    '1w': { ms: 7 * 24 * 60 * 60 * 1000, label: '1 week' },
    '30d': { ms: 30 * 24 * 60 * 60 * 1000, label: '30 days' },
};

// What the user would reasonably type for each of WhatsApp's three options.
const ALIASES = {
    '8h': '8h', '8hours': '8h', '8hour': '8h', '8': '8h',
    '1d': '1d', '1day': '1d', '24h': '1d', '24hours': '1d',
    '1w': '1w', '1week': '1w', '7d': '1w', '7days': '1w', 'week': '1w',
    '30d': '30d', '30days': '30d', '1m': '30d',
    'always': 'always', 'forever': 'always', 'never': 'always', 'inf': 'always', '0': 'always',
};

/**
 * @returns {{kind:'offset', ms:number, label:string} | {kind:'always'} | null}
 *          null means "not a valid choice" — never a silent default.
 */
function resolveDuration(args) {
    const raw = String((Array.isArray(args) ? args[0] : args) || '').trim().toLowerCase();
    if (!raw) return null;

    const key = ALIASES[raw] || raw;
    if (key === 'always') return { kind: 'always' };
    if (OFFSETS[key]) return { kind: 'offset', ...OFFSETS[key] };

    // A bare number is hours, but only 1-8760 (one year).
    const hours = Number(raw);
    if (Number.isFinite(hours) && hours >= 1 && hours <= 8760) {
        return {
            kind: 'offset',
            ms: Math.round(hours * 60 * 60 * 1000),
            label: `${hours} hour${hours === 1 ? '' : 's'}`,
        };
    }
    return null;
}

/** The exact value to hand to chatModify. */
function muteValueFor(choice) {
    return choice.kind === 'always' ? MUTE_FOREVER : Date.now() + choice.ms;
}

function usageText() {
    return (
        '🔕 *Pick how long to mute this chat.*\n\n' +
        '*Usage:* `.chatmute 8h`\n\n' +
        '*Options:*\n' +
        '• `8h` — 8 hours\n' +
        '• `1w` — 1 week\n' +
        '• `always` — until you unmute\n' +
        '• `1d` / `30d` — or any number of hours, e.g. `.chatmute 3`\n\n' +
        '_No default: a mute with the wrong duration expires without telling you._\n' +
        '_To mute a group member instead, use `.mute @user`._'
    );
}

const chatMute = {
    name: 'chatmute',
    aliases: ['cmute', 'mutechat'],
    description: 'Mute this chat for a chosen duration (app state)',
    usage: '.chatmute <8h|1w|always|1d|30d|hours>',
    ownerOnly: false,
    groupOnly: false,

    async execute(sock, msg, args, extra = {}) {
        const chatId = extra.from || msg.key?.remoteJid;
        const reply = extra.reply;
        if (!chatId) return reply('❌ Could not resolve this chat.');

        const choice = resolveDuration(args);
        if (!choice) return reply(usageText());

        try {
            const value = muteValueFor(choice);
            const result = await applyChatPatch(sock, chatId, { mute: value });
            if (!result.ok) return reply(explain(result.reason));

            if (choice.kind === 'always') {
                return reply('🔕 Chat muted until you unmute it.');
            }

            const until = new Date(value);
            return reply(`🔕 Chat muted for ${choice.label} (until ${until.toISOString().replace('T', ' ').slice(0, 16)} UTC).`);
        } catch (err) {
            return reply(`❌ Failed to mute this chat.\n\n_${err?.message || 'unknown error'}_`);
        }
    },
};

const chatUnmute = {
    name: 'chatunmute',
    aliases: ['cunmute', 'unmutechat'],
    description: 'Unmute notifications for this chat (app state)',
    usage: '.chatunmute',
    ownerOnly: false,
    groupOnly: false,

    async execute(sock, msg, args, extra = {}) {
        const chatId = extra.from || msg.key?.remoteJid;
        const reply = extra.reply;
        if (!chatId) return reply('❌ Could not resolve this chat.');

        try {
            // null, not 0. Both produce muted:false, but null is the documented
            // unmute and does not depend on the || undefined quirk.
            const result = await applyChatPatch(sock, chatId, { mute: null });
            if (!result.ok) return reply(explain(result.reason));

            return reply('🔔 Chat unmuted.');
        } catch (err) {
            return reply(`❌ Failed to unmute this chat.\n\n_${err?.message || 'unknown error'}_`);
        }
    },
};

module.exports = [chatMute, chatUnmute];
module.exports.MUTE_FOREVER = MUTE_FOREVER;
module.exports.resolveDuration = resolveDuration;
module.exports.muteValueFor = muteValueFor;
