/**
 * WebP to PNG / MP4 / GIF Converter
 *
 * Decoding:
 *   1. sharp (libwebp) — handles static + animated WebP, composites frames correctly
 *   2. node-webpmux fallback — manual frame compositing onto a full canvas
 * Encoding:
 *   sharp → PNG, ffmpeg (raw RGBA input) → MP4/GIF
 */

const fs         = require('fs');
const path       = require('path');
const { exec }   = require('child_process');
const ffmpegPath = require('./ffmpegPath');
const { getTempDir } = require('../runtime/tempManager');
const sharp      = require('sharp');

const DIAG_LOG = path.join(__dirname, '..', '..', 'database', 'ffmpeg-errors.log');

function diagLog(detail, file = DIAG_LOG) {
    const line = `[${new Date().toISOString()}] ${detail}`;
    try { console.log('[FFMPEG-ERR]', line); } catch (_) {}
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, line + '\n');
    } catch (_) {}
}

/** First meaningful ffmpeg reason (for user display, post-sanitization). */
function ffmpegReasonLine(stderr, limit = 160) {
    const lines = String(stderr || '').split(/\r?\n/);
    const PATTERNS = [
        /Invalid data found when processing input/i,
        /Could not find codec parameters[^\n]*/i,
        /Cannot determine format[^\n]*/i,
        /Error opening (?:input|output) file[^\n]*/i,
        /No such file or directory[^\n]*/i,
        /not found/i,
    ];
    for (const re of PATTERNS) {
        for (let i = lines.length - 1; i >= 0; i--) {
            const line = lines[i];
            const m = line.match(re);
            if (m) {
                const start = line.indexOf(m[0]);
                return line.slice(start, start + limit).replace(/[)\s]+$/, '');
            }
        }
    }
    return '';
}

function run(cmd) {
    return new Promise((resolve, reject) => {
        exec(cmd, { maxBuffer: 100 * 1024 * 1024 }, (err, _stdout, stderr) => {
            if (err) {
                const reason = /not found/i.test(String(err.message)) && /ffmpeg/.test(String(err.message))
                    ? 'ffmpeg binary not found on this host'
                    : ffmpegReasonLine(stderr);
                diagLog(`conversion failed: ${err.message} | stderr tail: ${String(stderr || '').slice(-2000)}`);
                return reject(new Error('ffmpeg conversion failed' + (reason ? ` — ${reason}` : '')));
            }
            resolve();
        });
    });
}

function tmp(suffix, ts) {
    return path.join(getTempDir(), `webp_${ts}${suffix}`);
}

function clampFps(delayMs) {
    if (!delayMs || delayMs <= 0) return 15;
    return Math.max(10, Math.min(30, Math.round(1000 / delayMs)));
}

// ─── Decoder 1: sharp ────────────────────────────────────────────────────────
async function decodeWithSharp(webpBuffer) {
    const meta = await sharp(webpBuffer, { animated: true }).metadata();
    const { data, info } = await sharp(webpBuffer, { animated: true })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const pages = meta.pages || 1;
    const w = info.width;
    const h = meta.pageHeight || Math.floor(info.height / pages);
    if (!w || !h || data.length !== w * h * 4 * pages) {
        throw new Error('sharp returned unexpected frame data');
    }

    const delays = (Array.isArray(meta.delay) ? meta.delay : []).filter((d) => d > 0);
    const avgDelay = delays.length ? delays.reduce((a, b) => a + b, 0) / delays.length : 0;
    return { rgba: data, w, h, count: pages, fps: clampFps(avgDelay) };
}

// ─── Decoder 2: node-webpmux with canvas compositing ─────────────────────────
async function loadWebP(webpBuffer) {
    const { Image } = require('node-webpmux');
    await Image.initLib();
    const img = new Image();
    await img.load(webpBuffer);
    const frameCount = Array.isArray(img.frames) ? img.frames.length : 0;
    return { img, frameCount };
}

async function decodeWithWebpmux(webpBuffer) {
    const { img, frameCount } = await loadWebP(webpBuffer);
    const w = img.width;
    const h = img.height;
    const canvasSize = w * h * 4;

    if (frameCount === 0) {
        const px = await img.getImageData();
        if (!px || px.length !== canvasSize) throw new Error('Could not decode the WebP image as RGBA pixels');
        return { rgba: Buffer.from(px), w, h, count: 1, fps: 15 };
    }

    let canvas = Buffer.alloc(canvasSize);
    const out = [];
    let delaySum = 0;
    let delayN = 0;

    for (let i = 0; i < frameCount; i++) {
        const frame = img.frames[i];
        const px = await img.getFrameData(i);
        const fx = frame.x || 0;
        const fy = frame.y || 0;
        let fw = frame.width;
        let fh = frame.height;
        if (!fw || !fh) {
            if (px.length === canvasSize) { fw = w; fh = h; }
            else throw new Error('Frame size unknown and does not match canvas');
        }
        if (px.length !== fw * fh * 4) throw new Error('Frame pixel data length mismatch');

        for (let y = 0; y < fh; y++) {
            const cy = y + fy;
            if (cy < 0 || cy >= h) continue;
            for (let x = 0; x < fw; x++) {
                const cx = x + fx;
                if (cx < 0 || cx >= w) continue;
                const s = (y * fw + x) * 4;
                const d = (cy * w + cx) * 4;
                const a = px[s + 3];
                if (frame.blend === false || a === 255) {
                    canvas[d] = px[s]; canvas[d + 1] = px[s + 1]; canvas[d + 2] = px[s + 2]; canvas[d + 3] = a;
                } else if (a > 0) {
                    const da = canvas[d + 3];
                    const outA = a + (da * (255 - a)) / 255;
                    for (let c = 0; c < 3; c++) {
                        canvas[d + c] = Math.round((px[s + c] * a + (canvas[d + c] * da * (255 - a)) / 255) / outA);
                    }
                    canvas[d + 3] = Math.round(outA);
                }
            }
        }

        out.push(Buffer.from(canvas));

        if (frame.dispose) {
            for (let y = 0; y < fh; y++) {
                const cy = y + fy;
                if (cy < 0 || cy >= h) continue;
                for (let x = 0; x < fw; x++) {
                    const cx = x + fx;
                    if (cx < 0 || cx >= w) continue;
                    const d = (cy * w + cx) * 4;
                    canvas[d] = canvas[d + 1] = canvas[d + 2] = canvas[d + 3] = 0;
                }
            }
        }

        if (frame.delay > 0) { delaySum += frame.delay; delayN++; }
    }

    return {
        rgba: Buffer.concat(out),
        w,
        h,
        count: frameCount,
        fps: clampFps(delayN ? delaySum / delayN : 0),
    };
}

async function decodeFrames(webpBuffer) {
    try {
        return await decodeWithSharp(webpBuffer);
    } catch (e) {
        console.log('[WEBP-ERR] sharp decode failed, falling back to webpmux:', e.message);
        return decodeWithWebpmux(webpBuffer);
    }
}

function pngFromRgba(rgba, w, h) {
    return sharp(rgba, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
}

/**
 * Convert WebP to PNG (first frame for animated).
 * @param {Buffer} webpBuffer
 * @returns {Promise<Buffer>} PNG buffer
 */
async function webp2png(webpBuffer) {
    try {
        let png;
        try {
            png = await sharp(webpBuffer, { pages: 1 }).png().toBuffer();
        } catch (e) {
            console.log('[WEBP-ERR] sharp png failed, falling back to webpmux:', e.message);
            const { rgba, w, h } = await decodeWithWebpmux(webpBuffer);
            png = await pngFromRgba(rgba.subarray(0, w * h * 4), w, h);
        }
        if (png.length < 8 || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
            throw new Error('Invalid PNG produced');
        }
        return png;
    } catch (err) {
        console.log('[WEBP-ERR] webp2png:', err.message);
        throw err;
    }
}

/**
 * Convert animated WebP sticker to MP4 video.
 * @param {Buffer} webpBuffer
 * @returns {Promise<Buffer>} MP4 buffer
 */
async function webp2mp4(webpBuffer) {
    const ts      = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const rawPath = tmp('_rgba.bin', ts);
    const outPath = tmp('_out.mp4', ts);
    try {
        const { rgba, w, h, fps } = await decodeFrames(webpBuffer);
        fs.writeFileSync(rawPath, rgba);

        await run(
            `"${ffmpegPath()}" -y ` +
            `-f rawvideo -pix_fmt rgba -video_size ${w}x${h} -framerate ${fps} -i "${rawPath}" ` +
            `-vf "scale=512:512:flags=lanczos:force_original_aspect_ratio=decrease,` +
            `pad=512:512:(ow-iw)/2:(oh-ih)/2:color=black" ` +
            `-c:v libx264 -pix_fmt yuv420p -movflags +faststart "${outPath}"`
        );

        if (!fs.existsSync(outPath)) throw new Error('MP4 output not produced');
        const buf = fs.readFileSync(outPath);
        if (!buf || buf.length === 0) throw new Error('MP4 buffer is empty');
        return buf;
    } catch (err) {
        console.log('[FFMPEG-ERR] webp2mp4:', err.message);
        throw err;
    } finally {
        try { fs.unlinkSync(rawPath); } catch {}
        try { fs.unlinkSync(outPath); } catch {}
    }
}

/**
 * Convert animated WebP sticker to GIF.
 * @param {Buffer} webpBuffer
 * @returns {Promise<Buffer>} GIF buffer
 */
async function webp2gif(webpBuffer) {
    const ts       = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const rawPath  = tmp('_rgba.bin', ts);
    const palPath  = tmp('_pal.png', ts);
    const outPath  = tmp('_out.gif', ts);
    try {
        const { rgba, w, h, fps } = await decodeFrames(webpBuffer);
        fs.writeFileSync(rawPath, rgba);

        await run(
            `"${ffmpegPath()}" -y ` +
            `-f rawvideo -pix_fmt rgba -video_size ${w}x${h} -framerate ${fps} -i "${rawPath}" ` +
            `-vf "scale=512:512:flags=lanczos:force_original_aspect_ratio=decrease,` +
            `pad=512:512:(ow-iw)/2:(oh-ih)/2,palettegen" "${palPath}"`
        );

        await run(
            `"${ffmpegPath()}" -y ` +
            `-f rawvideo -pix_fmt rgba -video_size ${w}x${h} -framerate ${fps} -i "${rawPath}" ` +
            `-i "${palPath}" ` +
            `-filter_complex "scale=512:512:flags=lanczos:force_original_aspect_ratio=decrease,` +
            `pad=512:512:(ow-iw)/2:(oh-ih)/2[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=5" ` +
            `-loop 0 "${outPath}"`
        );

        if (!fs.existsSync(outPath)) throw new Error('GIF output not produced');
        const buf = fs.readFileSync(outPath);
        if (!buf || buf.length === 0) throw new Error('GIF buffer is empty');
        return buf;
    } catch (err) {
        console.log('[FFMPEG-ERR] webp2gif:', err.message);
        throw err;
    } finally {
        try { fs.unlinkSync(rawPath); } catch {}
        try { fs.unlinkSync(palPath); } catch {}
        try { fs.unlinkSync(outPath); } catch {}
    }
}

module.exports = { webp2png, webp2gif, webp2mp4 };
