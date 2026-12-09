const axios = require("axios");
const FormData = require("form-data");
const { downloadMediaMessage } = require("@whiskeysockets/baileys");
const { sendButtons } = require('../../utils/teddyButtons');
const fs = require("fs");
const path = require("path");
const os = require("os");
const { exec } = require("child_process");
const ffmpegPath = require('../../utils/media/ffmpegPath');
const APIs = require("../../utils/ai/api");
const { promisify } = require("util");
const yts = require("yt-search");

const execAsync = promisify(exec);

// ─── unwrap wrapped messages (ephemeral / viewOnce / etc.) ───────────────────
function unwrapMessage(message) {
    let m = message;
    for (let i = 0; i < 5 && m; i++) {
        const inner =
            m.ephemeralMessage?.message ||
            m.viewOnceMessage?.message ||
            m.viewOnceMessageV2?.message ||
            m.viewOnceMessageV2Extension?.message ||
            m.documentWithCaptionMessage?.message ||
            m.editedMessage?.message;
        if (!inner) break;
        m = inner;
    }
    return m;
}

// ─── extract button response id + display text from any known format ─────────
function extractButtonResponse(rawMessage) {
    const m = unwrapMessage(rawMessage);
    if (!m) return { id: null, text: null };

    if (m.buttonsResponseMessage) {
        return {
            id: m.buttonsResponseMessage.selectedButtonId || null,
            text: m.buttonsResponseMessage.selectedDisplayText || null,
        };
    }

    if (m.templateButtonReplyMessage) {
        return {
            id: m.templateButtonReplyMessage.selectedId || null,
            text: m.templateButtonReplyMessage.selectedDisplayText || null,
        };
    }

    if (m.interactiveResponseMessage) {
        const nf = m.interactiveResponseMessage.nativeFlowResponseMessage;
        if (nf?.paramsJson) {
            try {
                const p = JSON.parse(nf.paramsJson);
                return {
                    id: p.id || null,
                    text: p.display_text || m.interactiveResponseMessage.body?.text || null,
                };
            } catch {}
        }
        return { id: null, text: m.interactiveResponseMessage.body?.text || null };
    }

    if (m.listResponseMessage) {
        return {
            id: m.listResponseMessage.singleSelectReply?.selectedRowId || null,
            text: m.listResponseMessage.title || null,
        };
    }

    return { id: null, text: null };
}

// ─── ffmpeg: extract 15s mono MP3 clip ───────────────────────────────────────
async function extractAudioClip(buffer, durationSec = 15) {
    const tmpDir = path.join(process.cwd(), "tmp", "shazam");
    if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });

    const ts = Date.now();
    const inputPath = path.join(tmpDir, `shazam_in_${ts}.ogg`);
    const outputPath = path.join(tmpDir, `shazam_out_${ts}.mp3`);

    fs.writeFileSync(inputPath, buffer);

    try {
        await execAsync(
            `"${ffmpegPath()}" -v quiet -nostats -i "${inputPath}" -t ${durationSec} -ar 44100 -ac 1 -b:a 128k -y "${outputPath}"`,
            { timeout: 30000 },
        );
        const result = fs.readFileSync(outputPath);
        try { fs.unlinkSync(inputPath); } catch {}
        try { fs.unlinkSync(outputPath); } catch {}
        return result;
    } catch {
        try { fs.unlinkSync(inputPath); } catch {}
        return buffer;
    }
}

// ─── ffmpeg: convert MP3 buffer to OGG/Opus (WhatsApp voice note) ────────────
async function convertToOpus(buffer) {
    const tmpDir = path.join(os.tmpdir(), "shazam_opus");
    if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });

    const ts = Date.now();
    const inputPath = path.join(tmpDir, `in_${ts}.mp3`);
    const outputPath = path.join(tmpDir, `out_${ts}.ogg`);

    fs.writeFileSync(inputPath, buffer);

    try {
        await execAsync(
            `"${ffmpegPath()}" -v quiet -nostats -i "${inputPath}" -c:a libopus -b:a 64k -ac 1 -ar 48000 -f ogg -y "${outputPath}"`,
            { timeout: 60000 },
        );
        return fs.readFileSync(outputPath);
    } finally {
        try { fs.unlinkSync(inputPath); } catch {}
        try { fs.unlinkSync(outputPath); } catch {}
    }
}

// ─── multi-API song identification ───────────────────────────────────────────
async function identifySong(audioBuffer) {
    const identifyApis = [
        {
            name: "AudD",
            identify: async (buf) => {
                const base64 = buf.toString("base64");
                const res = await axios.post(
                    "https://api.audd.io/",
                    {
                        audio: base64,
                        return: "apple_music,spotify",
                        api_token: "test",
                    },
                    { timeout: 30000 },
                );
                if (res.data?.status === "success" && res.data?.result) {
                    const r = res.data.result;
                    return {
                        title: r.title || "Unknown",
                        artist: r.artist || "Unknown",
                        album: r.album || "",
                        releaseDate: r.release_date || "",
                        label: r.label || "",
                        timecode: r.timecode || "",
                        songLink: r.song_link || "",
                        spotify: r.spotify?.external_urls?.spotify || "",
                        appleMusic: r.apple_music?.url || "",
                    };
                }
                return null;
            },
        },
        {
            name: "Keith Shazam",
            identify: async (buf) => {
                const form = new FormData();
                form.append("file", buf, {
                    filename: "audio.mp3",
                    contentType: "audio/mpeg",
                });
                const res = await axios.post(
                    "https://apiskeith2-production-ec66.up.railway.app/ai/shazam",
                    form,
                    { headers: form.getHeaders(), timeout: 30000 },
                );
                const r = res.data?.result || res.data;
                if (r && (r.title || r.track)) {
                    return {
                        title: r.title || r.track?.title || "Unknown",
                        artist: r.artist || r.track?.subtitle || "Unknown",
                        album:
                            r.album ||
                            r.track?.sections?.[0]?.metadata?.[0]?.text ||
                            "",
                        releaseDate: r.release_date || "",
                        label: r.label || "",
                        songLink: r.url || r.track?.url || "",
                        spotify: "",
                        appleMusic: "",
                    };
                }
                return null;
            },
        },
        {
            name: "Ryzen Shazam",
            identify: async (buf) => {
                const form = new FormData();
                form.append("file", buf, {
                    filename: "audio.mp3",
                    contentType: "audio/mpeg",
                });
                const res = await axios.post(
                    "https://api.ryzendesu.vip/api/ai/shazam",
                    form,
                    { headers: form.getHeaders(), timeout: 30000 },
                );
                const r = res.data?.result || res.data;
                if (r && (r.title || r.track)) {
                    return {
                        title: r.title || r.track?.title || "Unknown",
                        artist: r.artist || r.track?.subtitle || "Unknown",
                        album: r.album || "",
                        releaseDate: "",
                        label: "",
                        songLink: r.url || "",
                        spotify: "",
                        appleMusic: "",
                    };
                }
                return null;
            },
        },
    ];

    for (const api of identifyApis) {
        try {
            const result = await api.identify(audioBuffer);
            if (result) {
                return result;
            }
        } catch (err) {
            console.log(`[SHAZAM] ${api.name} failed: ${err.message}`);
        }
    }

    return null;
}

// ─── resolve quoted media ─────────────────────────────────────────────────────
function resolveQuotedMsg(msg) {
    const inner = unwrapMessage(msg.message) || {};
    const ctx =
        inner.extendedTextMessage?.contextInfo ||
        inner.audioMessage?.contextInfo ||
        inner.videoMessage?.contextInfo;
    if (!ctx?.quotedMessage) return null;
    return {
        key: {
            remoteJid: msg.key.remoteJid,
            id: ctx.stanzaId,
            participant: ctx.participant,
        },
        message: ctx.quotedMessage,
    };
}

function getMediaType(msgObj) {
    const m = unwrapMessage(msgObj?.message) || {};
    if (m.audioMessage) return { type: "audio", ext: "ogg" };
    if (m.videoMessage) return { type: "video", ext: "mp4" };
    return null;
}

// ─── YouTube search ──────────────────────────────────────────────────────────
async function searchYouTube(query) {
    const result = await yts(`${query} official audio`);
    if (!result?.videos?.length) throw new Error("No YouTube results found");
    return result.videos[0];
}

// ─── YouTube audio download (via Supreme API) ────────────────────────────────
async function downloadAudio(videoUrl) {
    const res = await APIs.getSupremeYouTubeAudioByUrl(videoUrl);
    if (res?.download) return { result: res.download, title: res.title };
    throw new Error("Supreme API returned no audio download URL");
}

function safeFileName(str) {
    return String(str).replace(/[\\/:*?"<>|]/g, "").replace(/\s+/g, " ").trim().slice(0, 100) || "song";
}

// ─── Command ──────────────────────────────────────────────────────────────────
module.exports = {
    name: "shazam",
    aliases: ["whatsong", "findsong", "identify", "musicid"],
    category: "media",
    description: "Identify a song from audio. Reply to audio/voice note or search by name.",
    usage: ".shazam — reply to audio  |  .shazam <song name> — text search",

    async execute(sock, msg, args, extra) {
        const from = extra.from;

        // ── Text search mode ──────────────────────────────────────────────────
        if (args.length > 0) {
            const searchQuery = args.join(" ");
            await sock.sendMessage(from, { react: { text: "🔍", key: msg.key } });

            try {
                const results = await yts(searchQuery);

                if (!results?.videos?.length) {
                    return extra.reply(`❌ No results found for *"${searchQuery}"*`);
                }

                const top = results.videos.slice(0, 5);
                let text = `🎵 *Search Results for:* "${searchQuery}"\n\n`;
                top.forEach((v, i) => {
                    text += `${i + 1}. *${v.title}*\n`;
                    text += `   👤 ${v.author.name}\n`;
                    text += `   ⏱️ ${v.timestamp} | 👁️ ${v.views?.toLocaleString() || "N/A"}\n`;
                    text += `   🔗 ${v.url}\n\n`;
                });

                await sock.sendMessage(from, { text }, { quoted: msg });
                await sock.sendMessage(from, { react: { text: "✅", key: msg.key } });
            } catch (err) {
                await sock.sendMessage(from, { react: { text: "❌", key: msg.key } });
                await extra.reply(`❌ Search failed: ${err.message}`);
            }
            return;
        }

        // ── Audio identification mode ─────────────────────────────────────────
        let targetMsg = msg;
        let mediaInfo = getMediaType(msg);

        if (!mediaInfo) {
            const quoted = resolveQuotedMsg(msg);
            if (quoted) {
                mediaInfo = getMediaType(quoted);
                if (mediaInfo) targetMsg = quoted;
            }
        }

        if (!mediaInfo) {
            return extra.reply(
                `🎵 *SHAZAM* \n` +
                `⏭️ *.shazam* Reply to audio/video to identify\n` +
                `⚡ *.shazam <song name>* Search by text\n` +
                `🌠 *🎵 Powered by SHAZAM*`,
            );
        }

        await sock.sendMessage(from, { react: { text: "⏳", key: msg.key } });

        try {
            // ── Download ──────────────────────────────────────────────────────
            const buffer = await downloadMediaMessage(
                targetMsg,
                "buffer",
                {},
                { logger: undefined, reuploadRequest: sock.updateMediaMessage },
            );
            if (!buffer || buffer.length === 0)
                throw new Error("Failed to download media");

            await sock.sendMessage(from, { react: { text: "📥", key: msg.key } });

            // ── Extract 15s clip via ffmpeg ───────────────────────────────────
            const clip = await extractAudioClip(buffer, 15);

            // ── Identify song ─────────────────────────────────────────────────
            const songInfo = await identifySong(clip);

            if (!songInfo) {
                await sock.sendMessage(from, { react: { text: "❌", key: msg.key } });
                return extra.reply(
                    `❌ *Song not identified*\n\n` +
                    `Could not recognize this audio.\n\n` +
                    `*Tips:*\n` +
                    `• Use clear audio (not distorted)\n` +
                    `• 10–15 seconds of the main melody\n` +
                    `• Avoid excessive background noise`,
                );
            }

            // ── Build result text ─────────────────────────────────────────────
            let resultText = `🎶 *Song Identified!*\n\n`;
            resultText += `📝 *Title:*    ${songInfo.title}\n`;
            resultText += `🎤 *Artist:*   ${songInfo.artist}\n`;
            if (songInfo.album)       resultText += `💿 *Album:*    ${songInfo.album}\n`;
            if (songInfo.releaseDate) resultText += `📅 *Released:* ${songInfo.releaseDate}\n`;
            if (songInfo.label)       resultText += `🏷️ *Label:*    ${songInfo.label}\n`;
            if (songInfo.timecode)    resultText += `⏱️ *Timecode:* ${songInfo.timecode}\n`;

            await sock.sendMessage(from, { react: { text: "✅", key: msg.key } });
            console.log(`[SHAZAM] Identified: ${songInfo.artist} - ${songInfo.title}`);

            // ── Build buttons ─────────────────────────────────────────────────
            const dateNow = Date.now();
            const ytQuery = encodeURIComponent(`${songInfo.title} ${songInfo.artist}`);
            const ytUrl   = `https://www.youtube.com/results?search_query=${ytQuery}`;

            const formats = [
                { mode: "audio", id: `shazam_audio_${dateNow}`, text: "🎵 Audio (MP3)" },
                { mode: "doc",   id: `shazam_doc_${dateNow}`,   text: "📄 Document (MP3)" },
                { mode: "ptt",   id: `shazam_ptt_${dateNow}`,   text: "🎙️ Voice Note" },
            ];

            const allButtons = [
                ...formats.map((f) => ({ id: f.id, text: f.text })),
                {
                    name: "cta_url",
                    buttonParamsJson: JSON.stringify({
                        display_text: "▶️ YouTube Search",
                        url: ytUrl,
                    }),
                },
            ];

            try {
                await sendButtons(
                    sock,
                    from,
                    {
                        text: resultText,
                        footer: "🎵 Powered by Shazam",
                        buttons: allButtons,
                    },
                    { quoted: msg },
                );
            } catch (_) {
                // Fallback: plain text, no buttons available
                let plain = resultText;
                plain += `\n🔗 *YouTube:* ${ytUrl}`;
                plain += `\n\n▶️ *To download:* \`.play ${songInfo.title} ${songInfo.artist}\``;
                await sock.sendMessage(from, { text: plain }, { quoted: msg });
            }

            // ── Listen for format button taps ─────────────────────────────────
            let busy = false;
            let cachedMp3 = null;
            let cleanupTimer;

            const handleFormatTap = async (event) => {
                const list = event?.messages || [];
                for (const m of list) {
                    if (!m?.message) continue;

                    const { id: selectedId, text: selectedText } = extractButtonResponse(m.message);
                    if (!selectedId && !selectedText) continue;

                    console.log(`[SHAZAM] tap id=${selectedId} text=${selectedText}`);

                    const chosen = formats.find(
                        (f) =>
                            selectedId === f.id ||
                            (!selectedId && selectedText === f.text),
                    );
                    if (!chosen) continue;

                    // Ignore taps while a download is already running
                    if (busy) return;
                    busy = true;

                    await sock.sendMessage(from, { react: { text: "🔍", key: msg.key } });

                    try {
                        // Download MP3 once, reuse for other formats
                        if (!cachedMp3) {
                            const searchTerm = `${songInfo.title} ${songInfo.artist}`;
                            const video = await searchYouTube(searchTerm);

                            await sock.sendMessage(from, { react: { text: "⬇️", key: msg.key } });

                            const apiData = await downloadAudio(video.url);
                            cachedMp3 = await APIs.downloadAudioBuffer(apiData.result);
                        }

                        await sock.sendMessage(from, { react: { text: "📤", key: msg.key } });

                        const fileName = `${safeFileName(`${songInfo.artist} - ${songInfo.title}`)}.mp3`;

                        if (chosen.mode === "audio") {
                            await sock.sendMessage(from, {
                                audio: cachedMp3,
                                mimetype: "audio/mpeg",
                            }, { quoted: m });
                        } else if (chosen.mode === "doc") {
                            await sock.sendMessage(from, {
                                document: cachedMp3,
                                mimetype: "audio/mpeg",
                                fileName,
                            }, { quoted: m });
                        } else if (chosen.mode === "ptt") {
                            const opus = await convertToOpus(cachedMp3);
                            await sock.sendMessage(from, {
                                audio: opus,
                                mimetype: "audio/ogg; codecs=opus",
                                ptt: true,
                            }, { quoted: m });
                        }

                        await sock.sendMessage(from, { react: { text: "✅", key: msg.key } });

                    } catch (err) {
                        console.error("[SHAZAM download]", err.message);
                        await sock.sendMessage(from, { react: { text: "❌", key: msg.key } });
                        await sock.sendMessage(from, {
                            text: `❌ Download failed: ${err.message}\n\n_Try: \`.play ${songInfo.title} ${songInfo.artist}\`_`,
                        }, { quoted: m });
                    } finally {
                        busy = false;
                    }
                    return;
                }
            };

            sock.ev.on("messages.upsert", handleFormatTap);

            // Auto-remove listener after 10 minutes to avoid memory leak
            cleanupTimer = setTimeout(() => {
                sock.ev.off("messages.upsert", handleFormatTap);
                cachedMp3 = null;
            }, 10 * 60 * 1000);

        } catch (err) {
            await sock.sendMessage(from, { react: { text: "❌", key: msg.key } });

            let errMsg = "Failed to identify the song.";
            if (err.message?.includes("download") || err.message?.includes("media")) {
                errMsg = "Failed to download media. Try again in a moment.";
            } else if (err.code === "ECONNABORTED" || err.message?.includes("timeout")) {
                errMsg = "Request timed out. Try a shorter or clearer clip.";
            } else if (err.response?.status === 404) {
                errMsg = "Song not found in the Shazam database.";
            } else if (err.response?.status >= 500) {
                errMsg = "Shazam service is temporarily unavailable.";
            }

            await extra.reply(`❌ *Shazam Error*\n\n${errMsg}`);
        }
    },
};
