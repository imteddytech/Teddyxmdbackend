const { sendButtons } = require('../../utils/teddyButtons');
const { applyFont } = require('../../utils/text/fontConverter');
const axios  = require('axios');
const fs     = require('fs');
const path   = require('path');
const os     = require('os');
const database = require('../../database');
const { resolveSenderPhone } = require('../../utils/jidHelper');

const DEFAULT_REPO = 'Teddyxmd/TEDDY-XMD';
const UA = { 'User-Agent': 'TEDDY_XMD_ULTRA', 'Accept': 'application/vnd.github+json' };

// large link-preview card pointing at the deving site
const DEV_WEB       = 'https://wa.me/254799963583';
const DEV_NAME     = 'TEDDY-TECH';
const DEV_BODY      = 'Bot Deployment Platform';
const DEV_THUMB_URL = 'https://u.pone.rs/dqsdgrua.jpeg'; // og:image of teddyxdev.new.tg

// thumbnail is downloaded once and cached in memory
let devThumbCache = null;
async function getdevThumb() {
    if (devThumbCache) return devThumbCache;
    try {
        const res = await axios.get(DEV_THUMB_URL, {
            responseType: 'arraybuffer',
            timeout: 15000,
            headers: { 'User-Agent': UA['User-Agent'] },
        });
        const buf = Buffer.from(res.data);
        if (buf.length) devThumbCache = buf;
    } catch (err) {
        console.error('[Repo] thumbnail error:', err.message);
    }
    return devThumbCache;
}

// tap messages already being served (stops the listener and the command both sending)
const handledTaps = new Set();
function claimTap(id) {
    if (!id || handledTaps.has(id)) return false;
    handledTaps.add(id);
    setTimeout(() => handledTaps.delete(id), 60000);
    return true;
}

function parseGitHubUrl(input) {
    try {
        const cleaned = String(input || '')
            .trim()
            .replace(/^(https?:\/\/)?(www\.)?github\.com\//, '');
        const parts = cleaned.split('/').filter(Boolean);
        if (parts.length < 2) return null;
        return {
            owner: parts[0],
            repo:  parts[1].replace(/\.git$/, ''),
        };
    } catch {
        return null;
    }
}

// strips ephemeral / view-once / device-sent wrappers
function unwrap(message) {
    let m = message;
    for (let i = 0; i < 6 && m; i++) {
        const inner =
            m.ephemeralMessage?.message ||
            m.viewOnceMessage?.message ||
            m.viewOnceMessageV2?.message ||
            m.documentWithCaptionMessage?.message ||
            m.deviceSentMessage?.message ||
            m.editedMessage?.message;
        if (!inner) break;
        m = inner;
    }
    return m;
}

// returns the button-response part of a message, or null if it isn't a button tap
function getButtonResponse(message) {
    const m = unwrap(message);
    if (!m) return null;
    return (
        m.buttonsResponseMessage ||
        m.templateButtonReplyMessage ||
        m.interactiveResponseMessage ||
        m.listResponseMessage ||
        null
    );
}

// downloads the repo zip to a temp file and sends it, then cleans up
// branch is optional: when missing, GitHub's HEAD (default branch) is used
async function sendRepoZip(sock, chatId, quoted, owner, repo, branch) {
    const ref = branch ? `refs/heads/${branch}` : 'HEAD';
    const zipUrl = `https://github.com/${owner}/${repo}/archive/${ref}.zip`;
    const filePath = path.join(os.tmpdir(), `${repo}-${Date.now()}.zip`);

    try {
        const res = await axios({
            method:       'get',
            url:          zipUrl,
            responseType: 'stream',
            timeout:      120000,
            headers:      { 'User-Agent': UA['User-Agent'] },
            maxRedirects: 5,
        });

        await new Promise((resolve, reject) => {
            const writer = fs.createWriteStream(filePath);
            res.data.on('error', reject);
            writer.on('error', reject);
            writer.on('finish', resolve);
            res.data.pipe(writer);
        });

        if (!fs.existsSync(filePath) || fs.statSync(filePath).size === 0) {
            throw new Error('ZIP download failed — file is empty');
        }

        await sock.sendMessage(chatId, {
            document: { stream: fs.createReadStream(filePath) },
            mimetype: 'application/zip',
            fileName: `${repo}.zip`,
        }, { quoted });
    } finally {
        if (fs.existsSync(filePath)) {
            try { fs.unlinkSync(filePath); } catch {}
        }
    }
}

async function serveZipTap(sock, chatId, tapMsg, owner, repo, branch) {
    try {
        await sock.sendMessage(chatId, { react: { text: '⏳', key: tapMsg.key } });
        await sendRepoZip(sock, chatId, tapMsg, owner, repo, branch);
        await sock.sendMessage(chatId, { react: { text: '✅', key: tapMsg.key } });
    } catch (err) {
        console.error('[Repo] ZIP error:', err.message);
        await sock.sendMessage(chatId, { react: { text: '❌', key: tapMsg.key } });
    }
}

module.exports = [
    // ───────────── .repo ─────────────
    {
        name: 'repo',
        aliases: ['github', 'git', 'source', 'rp', 'script'],
        category: 'general',
        description: 'Show a GitHub repository with a ZIP download button',
        usage: '.repo [github url or owner/repo]',
        ownerOnly: false,

        async execute(sock, msg, args, extra) {
            const chatId = extra.from;
            const prefix = database.getBotSetting('prefix') || '.';
            const parsed = parseGitHubUrl(args.join(' ').trim() || DEFAULT_REPO);

            if (!parsed) {
                return extra.reply(
                    applyFont(
                        `┏━━『 REPO 』━━\n\n` +
                        `➥ Usage ➜ ${prefix}repo <github url>\n\n` +
                        `┗━━━━━━━━━━━━━━━━`
                    )
                );
            }

            try {
                await sock.sendMessage(chatId, { react: { text: '⏳', key: msg.key } });

                const { data: r } = await axios.get(
                    `https://api.github.com/repos/${parsed.owner}/${parsed.repo}`,
                    { headers: UA, timeout: 15000 }
                );

                const token  = `gz${Date.now()}`;
                const owner  = r.owner.login;
                const name   = r.name;
                const branch = r.default_branch;

                // requester tag:
                //  - phone resolved  -> real tag (@number + mentionedJid), WhatsApp shows their name
                //  - phone unknown   -> plain "@pushName" (no ugly LID number), no mention
                const phone    = await resolveSenderPhone(sock, msg).catch(() => null);
                const pushName = (msg.pushName || '').trim();

                let tagText;
                let mentionList = [];
                if (phone) {
                    tagText = `@${phone}`;
                    mentionList = [`${phone}@s.whatsapp.net`];
                } else {
                    tagText = `@${pushName || 'there'}`;
                }

                // header and info are fonted separately; the greeting is its own block
                // between them and is NOT passed through applyFont so the tag stays intact
                const head     = applyFont(`┏━━『 GITHUB REPOSITORY 』━━\n\n`);
                const greeting = `Hey ${tagText}! 👋\n\n`;
                const info = applyFont(
                    `━━━━━━━━━━━━━━━━\n\n` +
                    `◆ Stars :   ${r.stargazers_count.toLocaleString()}\n` +
                    `◆ Forks :   ${r.forks_count.toLocaleString()}\n` +
                    `◆ Issues :  ${r.open_issues_count.toLocaleString()}\n` +
                    `◆ Name :    ${r.full_name}\n\n` +
                    `┗━━━━━━━━━━━━━━━━`
                );

                const devThumb = await getdevThumb();

                await sendButtons(sock, chatId, {
                    text: head + greeting + info,
                    footer: `Powered by ${database.getBotSetting('botName')}`,
                    mentions: mentionList,
                    contextInfo: {
                        mentionedJid: mentionList,
                        externalAdReply: {
                            showAdAttribution: false,
                            title: DEV_NAME,
                            body: DEV_BODY,
                            thumbnail: devThumb || undefined,
                            thumbnailUrl: devThumb ? undefined : DEV_THUMB_URL,
                            sourceUrl: DEV_WEB,
                            mediaType: 1,
                            renderLargerThumbnail: true,
                        },
                    },
                    buttons: [
                        {
                            name: 'cta_url',
                            buttonParamsJson: JSON.stringify({ display_text: '🔗 Open Repo', url: r.html_url }),
                        },
                        {
                            name: 'cta_url',
                            buttonParamsJson: JSON.stringify({ display_text: 'Contact Developer', url: DEV_WEB }),
                        },
                        // id doubles as a command so the bot's own handler can run it too
                        { id: `${prefix}ghzip ${owner}/${name} ${branch} ${token}`, text: '📦 Download ZIP' },
                    ],
                }, { quoted: msg });

                await sock.sendMessage(chatId, { react: { text: '✅', key: msg.key } });

                const onTap = async (event) => {
                    for (const m of event.messages || []) {
                        const resp = getButtonResponse(m.message);
                        if (!resp) continue;
                        if (!JSON.stringify(resp).includes(token)) continue;
                        if (!claimTap(m.key?.id)) continue;
                        await serveZipTap(sock, m.key.remoteJid, m, owner, name, branch);
                    }
                };

                sock.ev.on('messages.upsert', onTap);
                setTimeout(() => sock.ev.off('messages.upsert', onTap), 10 * 60 * 1000);

            } catch (err) {
                console.error('[Repo] error:', err.message);
                await sock.sendMessage(chatId, { react: { text: '❌', key: msg.key } });
                if (err.response?.status === 404) await extra.reply('Repository not found.');
                else if (err.response?.status === 403) await extra.reply('GitHub rate limit hit. Try again later.');
            }
        },
    },

    // ───────────── .ghzip (button target) ─────────────
    {
        name: 'ghzip',
        aliases: [],
        category: 'general',
        description: 'Internal: used by the Download ZIP button',
        usage: '.ghzip owner/repo branch',
        ownerOnly: false,

        async execute(sock, msg, args, extra) {
            const parsed = parseGitHubUrl(args[0]);
            if (!parsed) return;
            if (!claimTap(msg.key?.id)) return;
            await serveZipTap(sock, extra.from, msg, parsed.owner, parsed.repo, args[1]);
        },
    },

    // ───────────── .gitclone ─────────────
    {
        name: 'gitclone',
        aliases: ['gclone', 'clonerepo'],
        category: 'general',
        description: 'Download any public GitHub repository as a ZIP',
        usage: '.gitclone <github url>',
        ownerOnly: false,

        async execute(sock, msg, args, extra) {
            const chatId = extra.from;
            const prefix = database.getBotSetting('prefix') || '.';
            const input  = args.join(' ').trim();

            if (!input) {
                return extra.reply(
                    applyFont(
                        `┏━━『 GITCLONE 』━━\n\n` +
                        `➥ Usage ➜ ${prefix}gitclone <github url>\n\n` +
                        `➥ Example:\n` +
                        `   ${prefix}gitclone https://github.com/owner/repo\n\n` +
                        `┗━━━━━━━━━━━━━━━━`
                    )
                );
            }

            const parsed = parseGitHubUrl(input);
            if (!parsed) {
                return extra.reply(
                    applyFont(
                        `┏━━『 GITCLONE ERROR 』━━\n\n` +
                        `➥ Invalid GitHub URL\n` +
                        `➥ Expected: https://github.com/owner/repo\n\n` +
                        `┗━━━━━━━━━━━━━━━━`
                    )
                );
            }

            const { owner, repo } = parsed;

            await sock.sendMessage(chatId, { react: { text: '⏳', key: msg.key } });

            // null branch = GitHub's HEAD (always the default branch, no API needed)
            let defaultBranch = null;
            let repoName      = repo;

            try {
                const { data: repoData } = await axios.get(
                    `https://api.github.com/repos/${owner}/${repo}`,
                    { headers: UA, timeout: 10000 }
                );
                defaultBranch = repoData.default_branch || null;
                repoName      = repoData.name || repo;
            } catch (err) {
                if (err.response?.status === 404) {
                    await sock.sendMessage(chatId, { react: { text: '❌', key: msg.key } });
                    return extra.reply(
                        applyFont(
                            `┏━━『 GITCLONE ERROR 』━━\n\n` +
                            `➥ Repository not found\n` +
                            `➥ Make sure it exists and is public.\n\n` +
                            `┗━━━━━━━━━━━━━━━━`
                        )
                    );
                }
                // rate limit / network error: carry on with HEAD
            }

            try {
                await sendRepoZip(sock, chatId, msg, owner, repoName, defaultBranch);
                await sock.sendMessage(chatId, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                console.error('[GitClone] error:', err.message);
                await sock.sendMessage(chatId, { react: { text: '❌', key: msg.key } });
                await extra.reply(
                    applyFont(
                        `┏━━『 GITCLONE ERROR 』━━\n\n` +
                        `➥ Failed  ➜ ZIP Download\n` +
                        `➥ Reason  ➜ ${err.message}\n\n` +
                        `  Make sure the repo is public.\n\n` +
                        `┗━━━━━━━━━━━━━━━━`
                    )
                );
            }
        },
    },
];
