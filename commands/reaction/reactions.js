const axios = require('axios');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

// ─── File type checks ───────────────────────────────────────────
const isGif = (buf) => buf.length > 6 && buf.slice(0, 4).toString('ascii') === 'GIF8';
const isMp4 = (buf) => buf.length > 12 && buf.slice(4, 8).toString('ascii') === 'ftyp';

// ─── GIF → MP4 (so WhatsApp plays it as an animated GIF) ────────
const gifToMp4 = (gifBuffer) => new Promise((resolve, reject) => {
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const input = path.join(os.tmpdir(), `${id}.gif`);
    const output = path.join(os.tmpdir(), `${id}.mp4`);
    const cleanup = () => {
        try { fs.unlinkSync(input); } catch (_) {}
        try { fs.unlinkSync(output); } catch (_) {}
    };

    fs.writeFileSync(input, gifBuffer);

    execFile('ffmpeg', [
        '-y', '-i', input,
        '-movflags', 'faststart',
        '-pix_fmt', 'yuv420p',
        '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
        '-an',
        output
    ], { timeout: 30000 }, (err) => {
        if (err) { cleanup(); return reject(err); }
        try {
            const mp4 = fs.readFileSync(output);
            cleanup();
            resolve(mp4);
        } catch (e) {
            cleanup();
            reject(e);
        }
    });
});

// ─── Sources ────────────────────────────────────────────────────
// Live GIF endpoints from https://nekos.best/api/v2/endpoints (png-only ones excluded)
const NEKOS_ENDPOINTS = new Set([
    'angry', 'baka', 'bite', 'bleh', 'blowkiss', 'blush', 'bonk', 'bored',
    'carry', 'clap', 'confused', 'cry', 'cuddle', 'dance', 'facepalm', 'feed',
    'handhold', 'handshake', 'happy', 'highfive', 'hug', 'kabedon', 'kick',
    'kiss', 'lappillow', 'laugh', 'lurk', 'nod', 'nom', 'nope', 'nya', 'pat',
    'peck', 'poke', 'pout', 'punch', 'run', 'salute', 'shake', 'shocked',
    'shoot', 'shrug', 'sip', 'slap', 'sleep', 'smile', 'smug', 'spin', 'stare',
    'tableflip', 'teehee', 'think', 'thumbsup', 'tickle', 'wag', 'wave',
    'wink', 'yawn', 'yeet'
]);

const NEKOS_NAME_MAP = {
    'thinking': 'think',
    'kick3': 'kick',
    'surprised': 'shocked'
};

const KNIGHT_API = 'https://knightbotapi.stream/api/gif';
const KNIGHT_KEY = 'knight';

// The 29 types KnightBot's /api/gif supports
const KNIGHT_TYPES = new Set([
    'angry', 'bite', 'blush', 'bonk', 'bored', 'confused', 'cry', 'cuddle',
    'dance', 'facepalm', 'feed', 'handhold', 'happy', 'highfive', 'hug',
    'kiss', 'laugh', 'pat', 'poke', 'punch', 'shrug', 'sleep', 'slap',
    'smile', 'smug', 'tickle', 'wave', 'wink', 'yeet'
]);

const fromKnight = async (apiName) => {
    if (!KNIGHT_TYPES.has(apiName)) return null;
    try {
        const { data } = await axios.get(KNIGHT_API, {
            params: { apikey: KNIGHT_KEY, type: apiName },
            timeout: 15000
        });
        if (data?.success === false) return null;
        return data?.result?.url || data?.result?.image || null;
    } catch (_) {
        return null;
    }
};

const fromNekos = async (apiName) => {
    if (!NEKOS_ENDPOINTS.has(apiName)) return null;
    try {
        const { data } = await axios.get(`https://nekos.best/api/v2/${apiName}`, { timeout: 15000 });
        return data?.results?.[0]?.url || null;
    } catch (_) {
        return null;
    }
};

const fromWaifu = async (command) => {
    try {
        const { data } = await axios.get(`https://api.waifu.pics/sfw/${command}`, { timeout: 15000 });
        return data?.url || null;
    } catch (_) {
        return null;
    }
};

// ─── De-duplication: never repeat the same GIF back-to-back ─────
const RECENT_LIMIT = 15;   // remembered URLs per command
const MAX_ROLLS = 4;       // re-fetch attempts when a repeat comes back
const recentUrls = new Map();

const isRecent = (command, url) => recentUrls.get(command)?.includes(url) || false;

const remember = (command, url) => {
    const list = recentUrls.get(command) || [];
    list.push(url);
    while (list.length > RECENT_LIMIT) list.shift();
    recentUrls.set(command, list);
};

// One pass over the sources (KnightBot → nekos.best → waifu.pics).
// Returns the first URL not seen recently, or a repeat if every source repeated.
const getImageUrl = async (command) => {
    const apiName = NEKOS_NAME_MAP[command] || command;
    // KnightBot and nekos.best share many types, so randomise which goes first.
    // That mixes both GIF pools; the other one is still the fallback.
    const pool = [() => fromKnight(apiName), () => fromNekos(apiName)];
    if (Math.random() < 0.5) pool.reverse();
    const sources = [...pool, () => fromWaifu(command)];

    let repeat = null;
    for (const source of sources) {
        const url = await source();
        if (!url) continue;
        if (!isRecent(command, url)) return url;
        repeat = repeat || url;
    }
    return repeat;
};

// Re-rolls until a fresh GIF comes back (or attempts run out)
const pickFreshUrl = async (command) => {
    let lastRepeat = null;
    for (let i = 0; i < MAX_ROLLS; i++) {
        const url = await getImageUrl(command);
        if (!url) break;                         // no source returned anything
        if (!isRecent(command, url)) return url; // fresh
        lastRepeat = url;
    }
    return lastRepeat;
};

// ─── Main sender ────────────────────────────────────────────────
const fetchReactionImage = async ({ sock, msg, extra, command }) => {
    const from = extra.from || msg.key.remoteJid;
    try {
        const imageUrl = await pickFreshUrl(command);
        if (!imageUrl) throw new Error('No image URL returned from any source');

        remember(command, imageUrl);

        const response = await axios.get(imageUrl, { responseType: 'arraybuffer', timeout: 20000 });
        const buffer = Buffer.from(response.data);

        const label = command.replace(/[0-9]/g, '').replace(/_/g, ' ');
        const caption = `_${label.charAt(0).toUpperCase() + label.slice(1)}_`;

        // GIF / MP4 results are always sent as a looping video (gifPlayback)
        if (isGif(buffer) || isMp4(buffer)) {
            try {
                const mp4 = isMp4(buffer) ? buffer : await gifToMp4(buffer);
                await sock.sendMessage(from, {
                    video: mp4,
                    gifPlayback: true,
                    mimetype: 'video/mp4',
                    caption
                }, { quoted: msg });
                return;
            } catch (_) {
                // ffmpeg missing or conversion failed, fall through to image
            }
        }

        // Last resort (still pictures, or ffmpeg unavailable)
        await sock.sendMessage(from, { image: buffer, caption }, { quoted: msg });

    } catch (error) {
        await extra.reply(global.mess?.error || '❌ Failed to fetch reaction image.');
    }
};

// ─── Command table (one entry per command, no repeated boilerplate) ─
//   aliases : trigger words
//   name    : command name (usage is '.' + name)
//   api     : name sent to the sources (defaults to name)
//   label   : wording used in the description (defaults to api/name)
const REACTIONS = [
    { aliases: ['kiss', 'cium', 'beso'], name: 'kiss' },
    { aliases: ['cry'], name: 'cry' },
    { aliases: ['blush'], name: 'blush' },
    { aliases: ['dance'], name: 'dance' },
    { aliases: ['killgif'], name: 'killgif', api: 'kill' },
    { aliases: ['hug'], name: 'hug' },
    { aliases: ['kickgif', 'kick3'], name: 'kickgif', api: 'kick' },
    { aliases: ['slap'], name: 'slap' },
    { aliases: ['happy'], name: 'happy' },
    { aliases: ['bully'], name: 'bully' },
    { aliases: ['pat', 'headpat'], name: 'pat', label: 'head pat' },
    { aliases: ['wink'], name: 'wink' },
    { aliases: ['poke'], name: 'poke' },
    { aliases: ['cuddle'], name: 'cuddle' },
    { aliases: ['highfive', 'hi5'], name: 'highfive', label: 'high five' },
    { aliases: ['smile'], name: 'smile' },
    { aliases: ['wave'], name: 'wave' },
    { aliases: ['bite'], name: 'bite' },
    { aliases: ['lick'], name: 'lick' },
    { aliases: ['bonk'], name: 'bonk' },
    { aliases: ['yeet'], name: 'yeet' },
    { aliases: ['glomp'], name: 'glomp' },
    { aliases: ['stab'], name: 'stab' },
    { aliases: ['nom'], name: 'nom' },
    { aliases: ['tickle'], name: 'tickle' },
    { aliases: ['throw'], name: 'throw' },
    { aliases: ['facepalm'], name: 'facepalm' },
    { aliases: ['feed'], name: 'feed' },
    { aliases: ['spank'], name: 'spank' },
    { aliases: ['handhold', 'holdhands'], name: 'handhold' },
    { aliases: ['shoot'], name: 'shoot' },
    { aliases: ['punch'], name: 'punch' },
    { aliases: ['stare'], name: 'stare' },
    { aliases: ['comfort'], name: 'comfort' },
    { aliases: ['boop', 'boopnose'], name: 'boop' },
    { aliases: ['sleep'], name: 'sleep' },
    { aliases: ['shrug'], name: 'shrug' },
    { aliases: ['sip'], name: 'sip' },
    { aliases: ['clap'], name: 'clap' },
    { aliases: ['nervous'], name: 'nervous' },
    { aliases: ['scream'], name: 'scream' },
    { aliases: ['pout'], name: 'pout' },
    { aliases: ['bored'], name: 'bored' },
    { aliases: ['laugh'], name: 'laugh' },
    { aliases: ['shy'], name: 'shy' },
    { aliases: ['confused'], name: 'confused' },
    { aliases: ['angry'], name: 'angry' },
    { aliases: ['excited'], name: 'excited' },
    { aliases: ['fear'], name: 'fear' },
    { aliases: ['surprised'], name: 'surprised' },
    { aliases: ['thinking'], name: 'thinking' },
    { aliases: ['embarrassed'], name: 'embarrassed' },
    { aliases: ['tired'], name: 'tired' },
    { aliases: ['sad'], name: 'sad' },
    { aliases: ['love'], name: 'love' },
    { aliases: ['peace'], name: 'peace' },
    { aliases: ['victory', 'victorysign'], name: 'victory' },
    { aliases: ['point'], name: 'point' }
];

const article = (word) => (/^[aeiou]/i.test(word) ? 'an' : 'a');

module.exports = REACTIONS.map((r) => {
    const api = r.api || r.name;
    const label = r.label || api;
    return {
        command: r.aliases,
        name: r.name,
        category: 'reaction',
        description: `Send ${article(label)} ${label} reaction GIF`,
        usage: `.${r.name}`,
        execute: async (sock, msg, args, extra) => {
            await fetchReactionImage({ sock, msg, extra, command: api });
        }
    };
});
