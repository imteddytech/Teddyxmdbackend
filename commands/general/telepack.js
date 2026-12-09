
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const { spawn } = require('child_process');
const ffmpegPath = require('../../utils/media/ffmpegPath');
const { generateMessageID } = require('@whiskeysockets/baileys');
const database = require('../../database');
const { tgsToWebp } = require('../../utils/media/tgsToWebp');
const { getTempDir, deleteTempFile } = require('../../utils/runtime/tempManager');

// Keep bulk-pack progress out of the hosting console by default.
// Set TELEPACK_DEBUG=1 to restore detailed progress and warning logs.
const TELEPACK_DEBUG = /^(1|true|yes|on)$/i.test(String(process.env.TELEPACK_DEBUG || ''));
const telepackLog = (...args) => { if (TELEPACK_DEBUG) console.log(...args); };
const telepackWarn = (...args) => { if (TELEPACK_DEBUG) console.warn(...args); };

/** Google's img2webp from webp-converter (img2webp-bin is unpublished on npm) */
function getImg2WebpBin() {
  // webp-converter blocks require(.../package.json) via exports — resolve main then walk up
  const main = require.resolve('webp-converter');
  const root = path.join(path.dirname(main), '..');
  let bin;
  if (process.platform === 'win32') {
    bin = path.join(root, 'bin', 'libwebp_win64', 'bin', 'img2webp.exe');
  } else if (process.platform === 'darwin') {
    const arch = process.arch === 'arm64' ? 'libwebp_osx_arm64' : 'libwebp_osx';
    bin = path.join(root, 'bin', arch, 'bin', 'img2webp');
  } else {
    bin = path.join(root, 'bin', 'libwebp_linux', 'bin', 'img2webp');
  }
  if (process.platform !== 'win32' && fs.existsSync(bin)) {
    try {
      fs.chmodSync(bin, 0o755);
    } catch {
      // ignore
    }
  }
  return bin;
}

const WA_MAX_PER_PACK = 60;
const LOW_RESOURCE_MODE = /^(1|true|yes|on)$/i.test(String(process.env.LOW_RESOURCE_MODE || ''));
const DL_CONCURRENCY = LOW_RESOURCE_MODE ? 2 : 12;
const CONVERT_CONCURRENCY = LOW_RESOURCE_MODE ? 1 : 2;
const DOWNLOAD_BATCH_SIZE = LOW_RESOURCE_MODE ? 2 : 12;
const ANIMATED_FPS = LOW_RESOURCE_MODE ? 10 : 15;
/** WA silently blanks animated stickers over ~500KB */
const MAX_ANIMATED_WEBP_BYTES = 500 * 1024;

const CACHE_DIR = path.join(__dirname, '..', '..', 'cache', 'telepack');
fs.mkdirSync(CACHE_DIR, { recursive: true });

function cachePath(fileUniqueId) {
  const safe = String(fileUniqueId || '')
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .slice(0, 120);
  if (!safe) return null;
  return path.join(CACHE_DIR, `${safe}.webp`);
}

// Wipe stale cache on every boot — cache only persists within a single bot run
try {
  const existing = fs.readdirSync(CACHE_DIR);
  for (const f of existing) fs.unlinkSync(path.join(CACHE_DIR, f));
  if (existing.length) telepackLog(`[telepack] cache cleared on startup (${existing.length} file(s))`);
} catch (e) {
  telepackWarn('[telepack] cache startup clear failed:', e.message);
}

/** Helpers live in stickerpack.js so this file stays the command. */
function packLib() {
  return require('./stickerpack');
}

const tgApi = (token, method, params) =>
  axios.get(`https://api.telegram.org/bot${token}/${method}`, { params, timeout: 30000 });

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Progress reactor — skips duplicate emojis and never throws.
 * WhatsApp replaces the bot's previous reaction, so each call updates the status.
 */
function makeReactor(extra) {
  let last = null;
  return async (emoji) => {
    if (emoji === last) return;
    last = emoji;
    try {
      await extra.react(emoji);
    } catch {
      // reactions are cosmetic — never break the command
    }
  };
}

function extStats(items) {
  const counts = {};
  for (const it of items) {
    const e = (it.ext || '?').toLowerCase();
    counts[e] = (counts[e] || 0) + 1;
  }
  return counts;
}

function logConvertFail(item, err) {
  const msg = String(err?.message || err || 'unknown');
  const busy = /Resource temporarily unavailable|EAGAIN|ENOMEM|Cannot allocate|too many open/i.test(
    msg
  );
  telepackWarn(
    `[telepack] FAIL #${(item.i ?? 0) + 1}` +
      ` ext=${item.ext || '?'}` +
      ` size=${item.buffer?.length ?? 0}` +
      ` animated=${!!item.isAnimated}` +
      ` lottie=${!!item.isLottie}` +
      ` busy=${busy}` +
      ` | ${msg.slice(0, 280)}`
  );
}

/** Prefer the useful tail of ffmpeg stderr (banner is at the start). */
function ffmpegErrMessage(stderrBuf, code) {
  const full = Buffer.concat(stderrBuf).toString('utf8').replace(/\r/g, '');
  const lines = full
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const useful = lines.filter(
    (l) =>
      /error|invalid|failed|unknown|not found|does not|cannot|unsupported|no such|unavailable/i.test(
        l
      ) && !/^ffmpeg version/i.test(l)
  );
  const pick = useful.length
    ? useful.slice(-4).join(' | ')
    : lines.slice(-6).join(' | ') || `exit ${code}`;
  return pick.slice(-400);
}

/** Limit parallel ffmpeg to CONVERT_CONCURRENCY (shared across telepack cmds) */
let ffmpegActive = 0;
const ffmpegWaiters = [];
function withFfmpegLock(fn) {
  return new Promise((resolve, reject) => {
    const start = () => {
      ffmpegActive++;
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => {
          ffmpegActive--;
          const next = ffmpegWaiters.shift();
          if (next) next();
        });
    };
    if (ffmpegActive < CONVERT_CONCURRENCY) start();
    else ffmpegWaiters.push(start);
  });
}

function ffmpeg(args) {
  return new Promise((resolve, reject) => {
    const ff = spawn(ffmpegPath(), args);
    const err = [];
    ff.stderr.on('data', (d) => err.push(d));
    ff.on('error', (e) => reject(e));
    ff.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(ffmpegErrMessage(err, code)))
    );
  });
}

/**
 * Probe width/height. Prefer a file path (no stdin EPIPE).
 * Buffer path swallows EPIPE — ffmpeg often closes early after reading headers.
 */
function ffprobeSize(fileOrBuffer) {
  return new Promise((resolve) => {
    const usePipe = Buffer.isBuffer(fileOrBuffer);
    const ff = spawn(ffmpegPath(), ['-i', usePipe ? 'pipe:0' : fileOrBuffer, '-hide_banner']);
    const err = [];
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    ff.stderr.on('data', (d) => err.push(d));
    ff.on('error', () => done(null));
    ff.on('close', () => {
      const s = Buffer.concat(err).toString('utf8');
      const m =
        s.match(/Stream #.*Video:.*?(\d{2,5})x(\d{2,5})/i) || s.match(/(\d{2,5})x(\d{2,5})/);
      done(m ? { w: +m[1], h: +m[2] } : null);
    });
    if (usePipe) {
      // ffmpeg exits after probing headers → write() throws uncaught EPIPE without this
      ff.stdin.on('error', () => {});
      try {
        ff.stdin.end(fileOrBuffer);
      } catch {
        done(null);
      }
    }
  });
}

/** Run async work over items with a fixed concurrency pool */
async function mapPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) || 1 }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

function parsePackLink(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/(?:https?:\/\/)?t\.me\/addstickers\/([A-Za-z0-9_]+)/i);
  if (m) return m[1];
  if (/^[A-Za-z0-9_]+$/.test(s)) return s;
  return null;
}

async function resolveTelegramFile(token, fileId) {
  const { data } = await tgApi(token, 'getFile', { file_id: fileId });
  const filePath = data.result?.file_path;
  if (!filePath) throw new Error('Could not get file path');
  return {
    filePath,
    url: `https://api.telegram.org/file/bot${token}/${filePath}`,
    ext: path.extname(filePath).toLowerCase() || '.bin',
  };
}

async function downloadUrl(url) {
  const res = await axios.get(url, { responseType: 'arraybuffer', timeout: 60000 });
  return Buffer.from(res.data);
}

/**
 * Animated WebP via PNG sequence + img2webp — avoids ffmpeg libwebp blend=true ghost trails.
 */
async function encodeAnimatedWebpViaImg2webp(inp, out, core, framesDir, fps, quality = 75) {
  fs.mkdirSync(framesDir, { recursive: true });
  // clean leftover frames if retrying same dir
  try {
    for (const f of fs.readdirSync(framesDir)) {
      if (f.endsWith('.png')) fs.unlinkSync(path.join(framesDir, f));
    }
  } catch {
    // ignore
  }

  await ffmpeg([
    '-y',
    '-c:v',
    'libvpx-vp9',
    ...(LOW_RESOURCE_MODE ? ['-threads', '1'] : []),
    '-i',
    inp,
    '-an',
    '-vf',
    `${core},fps=${fps}`,
    '-pix_fmt',
    'rgba',
    ...(LOW_RESOURCE_MODE ? ['-threads', '1'] : []),
    path.join(framesDir, 'f_%04d.png'),
  ]);

  const frameFiles = fs
    .readdirSync(framesDir)
    .filter((f) => f.endsWith('.png'))
    .sort();
  if (!frameFiles.length) throw new Error('No frames produced for img2webp');

  const durationMs = Math.max(1, Math.round(1000 / fps));
  const args = ['-loop', '0', '-lossy', '-q', String(quality), '-m', '4'];
  for (const f of frameFiles) {
    args.push('-d', String(durationMs), path.join(framesDir, f));
  }
  args.push('-o', out);

  const bin = getImg2WebpBin();
  if (!fs.existsSync(bin)) {
    throw new Error(`img2webp binary missing at ${bin} — reinstall webp-converter`);
  }

  await new Promise((resolve, reject) => {
    const p = spawn(bin, args);
    const err = [];
    p.stderr.on('data', (d) => err.push(d));
    p.stdout.on('data', () => {});
    p.on('error', reject);
    p.on('close', (code) =>
      code === 0
        ? resolve()
        : reject(
            new Error(
              Buffer.concat(err).toString('utf8').slice(-400) || `img2webp exit ${code}`
            )
          )
    );
  });

  for (const f of frameFiles) {
    try {
      fs.unlinkSync(path.join(framesDir, f));
    } catch {
      // ignore
    }
  }
  try {
    fs.rmdirSync(framesDir);
  } catch {
    // ignore
  }
}

async function runWebpEncode(inp, out, animated, dims) {
  const already512 = dims && dims.w === 512 && dims.h === 512;
  const core = already512
    ? 'format=rgba'
    : 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=rgba';

  if (animated) {
    const framesDir = `${out}_frames`;
    await encodeAnimatedWebpViaImg2webp(inp, out, core, framesDir, ANIMATED_FPS, 75);
    let size = fs.statSync(out).size;
    if (size > MAX_ANIMATED_WEBP_BYTES) {
      // fewer frames / lower quality to fit WA ~500KB cap
      await encodeAnimatedWebpViaImg2webp(inp, out, core, framesDir, 10, 55);
      size = fs.statSync(out).size;
    }
    if (size > MAX_ANIMATED_WEBP_BYTES) {
      await encodeAnimatedWebpViaImg2webp(inp, out, core, framesDir, 8, 40);
    }
    return already512 ? 'img2webp-512' : 'img2webp';
  }

  // static — ffmpeg libwebp is fine (no animated blend bug)
  await ffmpeg([
    '-y',
    '-c:v',
    'libvpx-vp9',
    '-i',
    inp,
    '-an',
    '-vf',
    core,
    '-c:v',
    'libwebp',
    '-quality',
    '75',
    '-compression_level',
    '0',
    ...(LOW_RESOURCE_MODE ? ['-threads', '1'] : []),
    out,
  ]);
  return already512 ? 'primary-512' : 'primary';
}

async function runWebpEncodeLocked(inp, out, animated, label, dims) {
  const maxTries = 3;
  let lastErr;
  for (let attempt = 1; attempt <= maxTries; attempt++) {
    try {
      const mode = await withFfmpegLock(() => runWebpEncode(inp, out, animated, dims));
      if (attempt > 1) {
        telepackLog(`[telepack] encode OK ${label} on retry ${attempt} (${mode})`);
      }
      return mode;
    } catch (e) {
      lastErr = e;
      const busy = /Resource temporarily unavailable|EAGAIN|ENOMEM|Cannot allocate|too many open/i.test(
        String(e.message || '')
      );
      telepackWarn(
        `[telepack] encode fail ${label} attempt ${attempt}/${maxTries} busy=${busy} | ${String(e.message || e).slice(0, 200)}`
      );
      if (!busy || attempt === maxTries) break;
      await sleepMs(1000 * attempt);
    }
  }
  throw lastErr || new Error('ffmpeg encode failed');
}

/**
 * Convert Telegram media → WA WebP (no EXIF yet — applied once per pack chunk).
 * Mirrors .tg conversion, kept local so .tg is untouched.
 */
async function toWaWebpRaw(rawBuffer, ext, tempDir, tag) {
  const inp = path.join(tempDir, `${tag}_in${ext || '.bin'}`);
  const out = path.join(tempDir, `${tag}.webp`);

  try {
    if (ext === '.webp') return rawBuffer;

    if (ext === '.tgs') {
      await Promise.race([
        tgsToWebp(rawBuffer, out, tempDir, tag),
        sleepMs(45000).then(() => {
          throw new Error('tgs conversion timeout (45s)');
        }),
      ]);
      if (!fs.existsSync(out)) throw new Error('Animated WebP conversion failed');
      return fs.readFileSync(out);
    }

    fs.writeFileSync(inp, rawBuffer);
    const animated = ext === '.webm' || ext === '.mp4';
    const dims = animated ? await ffprobeSize(inp) : null;
    await Promise.race([
      runWebpEncodeLocked(inp, out, animated, `${tag}${ext}`, dims),
      sleepMs(30000).then(() => {
        throw new Error(`webp encode timeout (30s) ${ext}`);
      }),
    ]);
    if (!fs.existsSync(out) || !fs.statSync(out).size) {
      throw new Error(`Empty webp output (${ext || 'unknown'})`);
    }
    const finalSize = fs.statSync(out).size;
    if (animated && finalSize > MAX_ANIMATED_WEBP_BYTES) {
      telepackWarn(`[telepack] oversized animated webp: ${finalSize} bytes (tag=${tag})`);
    }
    return fs.readFileSync(out);
  } finally {
    deleteTempFile(inp);
    deleteTempFile(out);
  }
}

function chunkArray(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function safeFileName(i) {
  return `${String(i).padStart(3, '0')}_${crypto.randomBytes(8).toString('hex')}.webp`;
}

module.exports = {
  name: 'telepack',
  aliases: ['tgpack', 'telegrampack', 'tpack', 'telesticker'],
  category: 'general',
  description: 'Telegram pack link → WhatsApp sticker pack',
  usage: '.telesticker <link> [packname]',

  async execute(sock, msg, args, extra) {
    const packSlug = parsePackLink(args[0]);
    if (!packSlug) {
      return extra.reply(
        '📦 *Telegram → WA pack*\n\n' +
          `\`${(extra.prefix || '.')}telesticker <link>\`\n` +
          `\`${(extra.prefix || '.')}telesticker <link> My Name\` — custom pack title\n\n` +
          `Example:\n\`${(extra.prefix || '.')}telepack https://t.me/addstickers/cutone_by_Fstick Tylorkids\`\n\n` +
          `_Default title = your WhatsApp display name. Packs with fewer than ${WA_MAX_PER_PACK} stickers are supported; larger packs are split automatically._`
      );
    }

    const customTitle = args.slice(1).join(' ').trim();
    const BOT_TOKEN = String(database.TELEGRAM_TOKEN || '').trim();
    if (!BOT_TOKEN) {
      return extra.reply('❌ The hard-coded Telegram bot token is not configured in database.js.');
    }

    const react = makeReactor(extra);

    try {
      // ⏳ queued / fetching pack info
      await react('⏳');

      const { createZip, sendPackPayload, sleep, rewriteWebpPackExif } = packLib();

      const { data: apiData } = await tgApi(BOT_TOKEN, 'getStickerSet', { name: packSlug });
      if (!apiData?.ok || !apiData.result?.stickers?.length) {
        throw new Error(apiData?.description || 'Sticker pack not found');
      }

      const set = apiData.result;
      const stickers = set.stickers;
      // Keep telepack naming consistent with take.js/takepack: use the
      // sender's WhatsApp display name unless a custom title is provided.
      const senderName = (msg.pushName || '').trim() || extra.sender.split('@')[0];
      const configuredAuthor = String(database.getBotSetting('author') || '').trim();
      const defaultPublisher = configuredAuthor || String(senderName || '').trim() || 'Telegram Stickers';
      const packTitle = customTitle || String(senderName || '').trim() || 'Telegram Stickers';
      const maxPerPack = WA_MAX_PER_PACK;

      // 📥 downloading
      await react('📥');

      const resolved = await mapPool(stickers, DL_CONCURRENCY, async (st, i) => {
        try {
          const file = await resolveTelegramFile(BOT_TOKEN, st.file_id);
          return {
            i,
            emoji: st.emoji || '🙂',
            isAnimated: !!(st.is_animated || st.is_video),
            isLottie: !!st.is_animated,
            fileUniqueId: st.file_unique_id,
            ...file,
          };
        } catch (e) {
          telepackWarn(`[telepack] getFile #${i + 1}:`, e.message);
          return null;
        }
      });
      const files = resolved.filter(Boolean);
      if (!files.length) throw new Error('Could not resolve any sticker files');

      const cacheHits = [];
      const needFetch = [];
      for (const f of files) {
        const cp = f.fileUniqueId ? cachePath(f.fileUniqueId) : null;
        if (cp && fs.existsSync(cp)) {
          try {
            cacheHits.push({
              i: f.i,
              emoji: f.emoji,
              isAnimated: f.isAnimated,
              isLottie: f.isLottie,
              webpBuf: fs.readFileSync(cp),
            });
            continue;
          } catch {
            // fall through to fetch
          }
        }
        needFetch.push(f);
      }
      telepackLog(`[telepack] cache hits=${cacheHits.length}/${files.length}`);
      const byExt = extStats(files);
      const tempDir = getTempDir();
      let ok = 0;
      let fail = 0;
      let downloadedCount = 0;
      const convertTotal = needFetch.length;
      const ready = [...cacheHits];

      telepackLog(
        `[telepack] mem rss=${(process.memoryUsage().rss / 1e6).toFixed(0)}MB heap=${(process.memoryUsage().heapUsed / 1e6).toFixed(0)}MB`
      );
      try {
        const tmp = fs.readdirSync(require('os').tmpdir());
        telepackLog(`[telepack] tmpdir entries=${tmp.length}`);
      } catch {
        // ignore
      }

      // Download and convert a small batch at a time. Releasing each batch's
      // source buffers keeps large Telegram sets from accumulating in memory.
      const convertTick = () => {
        if (!convertTotal) return;
        const pct = (ok + fail) / convertTotal;
        if (pct >= 0.75) react('🌖');
        else if (pct >= 0.5) react('🌗');
        else if (pct >= 0.25) react('🌘');
      };

      if (needFetch.length) await react('🔄');
      for (let offset = 0; offset < needFetch.length; offset += DOWNLOAD_BATCH_SIZE) {
        const batch = needFetch.slice(offset, offset + DOWNLOAD_BATCH_SIZE);
        const downloaded = await mapPool(batch, DL_CONCURRENCY, async (f) => {
          try {
            const buffer = await downloadUrl(f.url);
            return { ...f, buffer };
          } catch (e) {
            fail++;
            telepackWarn(`[telepack] download #${f.i + 1}:`, e.message);
            convertTick();
            return null;
          }
        });
        const rawItems = downloaded.filter(Boolean);
        downloadedCount += rawItems.length;
        const converted = rawItems.length
          ? await mapPool(rawItems, CONVERT_CONCURRENCY, async (item) => {
            const tag = `tele_${item.i}_${crypto.randomBytes(3).toString('hex')}`;
            try {
              telepackLog(
                `[telepack] convert start #${item.i + 1}/${files.length}` +
                  ` ext=${item.ext} size=${item.buffer?.length || 0}`
              );
              const webpBuf = await toWaWebpRaw(item.buffer, item.ext, tempDir, tag);
              const cp = item.fileUniqueId ? cachePath(item.fileUniqueId) : null;
              if (cp && webpBuf?.length) {
                try {
                  fs.writeFileSync(cp, webpBuf);
                } catch (e) {
                  telepackWarn(`[telepack] cache write failed:`, e.message);
                }
              }
              ok++;
              telepackLog(
                `[telepack] convert OK #${item.i + 1} ext=${item.ext} → webp=${webpBuf.length}` +
                  ` (ok=${ok} fail=${fail})`
              );
              convertTick();
              return {
                i: item.i,
                emoji: item.emoji,
                isAnimated: item.isAnimated,
                isLottie: item.isLottie,
                webpBuf,
              };
            } catch (e) {
              fail++;
              logConvertFail(item, e);
              convertTick();
              return null;
            }
          })
          : [];
        for (const item of converted) if (item) ready.push(item);
        // Drop references to raw source files and the temporary result array
        // before downloading the next batch.
        downloaded.length = 0;
        rawItems.length = 0;
        converted.length = 0;
      }

      ready.sort((a, b) => a.i - b.i);
      telepackLog(
        `[telepack] downloaded ${downloadedCount}/${needFetch.length} (cache ${cacheHits.length}) | convert ok=${ok} fail=${fail} ready=${ready.length}` +
          (Object.keys(byExt).length
            ? ` | ext ` +
              Object.entries(byExt)
                .map(([e, n]) => `${e}=${n}`)
                .join(' ')
            : '') +
          ` | lowResource=${LOW_RESOURCE_MODE}`
      );
      if (!ready.length) {
        throw new Error(
          `Could not convert any stickers (0/${files.length}). Ext: ` +
            (Object.keys(byExt).length
              ? Object.entries(byExt)
                  .map(([e, n]) => `${e}=${n}`)
                  .join(', ')
              : 'n/a')
        );
      }

      const chunks = chunkArray(ready, maxPerPack);
      const totalParts = chunks.length;

      // 📤 sending packs
      await react('📤');

      for (let p = 0; p < chunks.length; p++) {
        const chunk = chunks[p];
        const partName =
          totalParts > 1 ? `${packTitle} (${p + 1}/${totalParts})` : packTitle;
        const packId = generateMessageID();
        const entries = [];
        const metaStickers = [];

        for (let j = 0; j < chunk.length; j++) {
          const s = chunk[j];
          const fileName = safeFileName(j);
          const branded = await rewriteWebpPackExif(s.webpBuf, {
            packId,
            packName: partName,
            publisher: defaultPublisher,
            emojis: [s.emoji],
          });
          entries.push({ name: fileName, data: branded });
          metaStickers.push({
            fileName,
            isAnimated: !!s.isAnimated,
            emojis: [s.emoji],
            accessibilityLabel: '',
            isLottie: !!s.isLottie,
            mimetype: 'image/webp',
          });
        }

        const zipBuf = createZip(entries);
        const meta = {
          stickerPackId: packId,
          name: partName,
          publisher: defaultPublisher,
          stickers: metaStickers,
          trayIconFileName: `${packId}.png`,
          stickerPackOrigin: 2,
          imageDataHash: null,
        };

        await sendPackPayload(
          sock,
          extra.from,
          { meta, zipBuf, thumbBuf: null },
          { name: partName, publisher: defaultPublisher, newPackId: false }
        );

        if (p < chunks.length - 1) await sleep(2500);
      }

      // ✅ done
      await react('✅');
    } catch (e) {
      console.error('[telepack]', e);
      await react('❌');
      const errMsg =
        e?.response?.status === 401
          ? 'Invalid hard-coded Telegram bot token — check database.js'
          : e.message || 'Failed';
      return extra.reply(`❌ ${errMsg}`);
    }
  },
};
