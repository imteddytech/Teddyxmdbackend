/**
 * Render animated Telegram .tgs stickers to animated WebP with Skia Skottie.
 * CanvasKit's full WASM build includes Skottie and works without a DOM shim.
 * Frames are rasterized one at a time and piped to FFmpeg.
 */

const { spawn } = require('child_process');
const ffmpegPath = require('./ffmpegPath');

const tick = () => new Promise(resolve => setImmediate(resolve));

// Serialize access to the CanvasKit WASM renderer and its surfaces.
let tgsQueue = Promise.resolve();
function withTgsLock(fn) {
  const run = tgsQueue.then(fn, fn);
  tgsQueue = run.then(
    () => {},
    () => {}
  );
  return run;
}

let canvasKitPromise;
async function getRendererDependencies() {
  try {
    const pako = require('pako');
    const CanvasKitInit = require('canvaskit-wasm/full');
    const wasmPath = require.resolve('canvaskit-wasm/bin/full/canvaskit.wasm');
    canvasKitPromise ||= CanvasKitInit({ locateFile: () => wasmPath });
    const CanvasKit = await canvasKitPromise;
    if (typeof CanvasKit.MakeAnimation !== 'function') {
      throw new Error('The installed CanvasKit build does not include Skottie animation support.');
    }
    return { pako, CanvasKit };
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND') {
      const missing = String(error.message).match(/Cannot find module ['"]([^'"]+)['"]/i)?.[1]
        || String(error.message).match(/Cannot find package ['"]([^'"]+)['"]/i)?.[1]
        || 'renderer dependency';
      throw new Error(
        `Cannot convert animated Telegram stickers: missing ${missing}. ` +
        'Install the bot dependencies from package.json and restart the bot.'
      );
    }
    throw error;
  }
}

async function tgsToWebp(tgsBuffer, outPath, tempDir, tag) {
  return withTgsLock(() => tgsToWebpLocked(tgsBuffer, outPath, tempDir, tag));
}

async function tgsToWebpLocked(tgsBuffer, outPath, _tempDir, _tag) {
  const { pako, CanvasKit } = await getRendererDependencies();
  const data = JSON.parse(pako.inflate(tgsBuffer, { to: 'string' }));
  const animation = CanvasKit.MakeAnimation(JSON.stringify(data));
  if (!animation) throw new Error('CanvasKit Skottie could not parse this Telegram sticker animation.');

  const width = 512;
  const height = 512;
  const surface = CanvasKit.MakeSurface(width, height);
  if (!surface) {
    animation.delete();
    throw new Error('CanvasKit could not create a software rendering surface.');
  }

  const canvas = surface.getCanvas();
  const sourceFps = Number(data.fr) || animation.fps() || 60;
  const fps = Math.max(1, Math.min(15, sourceFps));
  const step = Math.max(1, Math.round(sourceFps / fps));
  const firstFrame = Number.isFinite(Number(data.ip)) ? Number(data.ip) : 0;
  const lastFrame = Number.isFinite(Number(data.op))
    ? Number(data.op)
    : firstFrame + animation.duration() * sourceFps;

  const ff = spawn(ffmpegPath(), [
    '-y',
    '-f',
    'image2pipe',
    '-vcodec',
    'png',
    '-framerate',
    String(fps),
    '-i',
    'pipe:0',
    '-c:v',
    'libwebp',
    '-preset',
    'default',
    '-loop',
    '0',
    '-vsync',
    '0',
    '-pix_fmt',
    'yuva420p',
    '-auto-alt-ref',
    '0',
    '-quality',
    '75',
    '-compression_level',
    '6',
    outPath,
  ]);

  const errBufs = [];
  ff.stderr.on('data', chunk => errBufs.push(chunk));
  const ffDone = new Promise((resolve, reject) => {
    ff.on('error', reject);
    ff.on('close', code => {
      if (code === 0) return resolve();
      const full = Buffer.concat(errBufs).toString('utf8').replace(/\r/g, '');
      const lines = full
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean);
      const useful = lines.filter(line => /error|invalid|failed|unknown|cannot|unsupported/i.test(line));
      reject(
        new Error(
          (useful.length ? useful.slice(-3).join(' | ') : lines.slice(-5).join(' | ')).slice(-400)
            || `ffmpeg exit ${code}`
        )
      );
    });
  });

  let frameCount = 0;
  let renderError;
  try {
    ff.stdin.on('error', () => {}); // Ignore EPIPE if ffmpeg exits early.
    for (let frame = firstFrame; frame < lastFrame; frame += step) {
      canvas.clear(CanvasKit.TRANSPARENT);
      animation.seekFrame(frame - firstFrame);
      animation.render(canvas, [0, 0, width, height]);
      surface.flush();
      await tick();

      const image = surface.makeImageSnapshot();
      let png;
      try {
        png = image.encodeToBytes(CanvasKit.ImageFormat.PNG);
      } finally {
        image.delete();
      }
      if (!png?.length) throw new Error(`CanvasKit failed to encode frame ${frame} as PNG.`);
      if (!ff.stdin.write(Buffer.from(png))) {
        await new Promise(resolve => ff.stdin.once('drain', resolve));
      }
      frameCount++;
    }
  } catch (error) {
    renderError = error;
  } finally {
    try {
      ff.stdin.end();
    } catch {
      // ignore
    }
    animation.delete();
    surface.delete();
  }

  if (renderError) {
    ff.kill();
    await ffDone.catch(() => {});
    throw renderError;
  }
  if (frameCount < 2) {
    ff.kill();
    await ffDone.catch(() => {});
    throw new Error('TGS rendered too few frames');
  }
  await ffDone;
}

module.exports = { tgsToWebp };
