/**
 * Prexzy APIs provider layer — free, key-less AI endpoints from
 * https://prexzyapis.com (docs: https://docs.prexzyapis.com).
 *
 * Why this exists: the chatbot's AI calls were pinned to one provider (NVIDIA
 * NIM, with a key baked into utils/api.js), so when that key is throttled,
 * revoked or the endpoint is down, every AI command fails. These are extra
 * providers in front of it — NVIDIA stays as the last fallback.
 *
 * Every endpoint below was verified live against prexzyapis.com before being
 * added. Several documented endpoints are NOT used because they are broken in
 * production (probed 2026-10-16):
 *
 *   /ai/ch          HTTP 500 "html.match is not a function"
 *   /ai/motif       HTTP 500 "motiftech.io rejected the chat request"
 *   /ai/mistral     returns "## An account is now required to use Vibe"
 *   /ai/ai4chat     returns "Invalid Request"
 *   /ai/gemini      HTTP 200 but the body is a canned error string
 *   /ai/qwen        HTTP 200 with an empty response
 *   /ai/aiserv      works, but every call burns 1 of 5 lifetime credits
 *
 * Working + verified:
 *   /ai/askgpt5     text ✔ | multi-turn `state` ✔ | image via `media` (accepts
 *                   a base64 data: URL) ✔  — 2nd turn recalled a fact from the 1st
 *   /ai/aiapk       text ✔ | image via `image` (public URL only, rejects data:) ✔
 *   /ai/charart     text ✔ | image via `image` + mode=vision ✔
 *   /ai/aiwriter-chat  text ✔ (returns result.text as an array)
 *   /ai/aiappgen    image ✔ raw JPEG bytes, 1024x1024  ← drop-in Buffer response
 *   /ai/genimage    image ✔ JSON { image_url }, 1024x1024 PNG (download to get bytes)
 *
 * Configuration (all optional, sane defaults):
 *   AI_DISABLE_PREXZY=true      skip every Prexzy provider (NVIDIA/OpenRouter only)
 *   AI_PROVIDER_ORDER=a,b,c     chat order, default "askgpt5,aiapk,charart,aiwriter"
 *   AI_IMAGE_ORDER=a,b          image order, default "aiappgen,genimage"
 *   PREXZY_BASE_URL=...         override the base url (default https://prexzyapis.com)
 *   AI_TIMEOUT_MS=45000         per-request timeout
 *   AI_PROVIDER_DEBUG=true      log every attempt/failure
 */

'use strict';

const axios = require('axios');

const BASE_URL = (process.env.PREXZY_BASE_URL || 'https://prexzyapis.com').replace(/\/+$/, '');

const DEFAULT_CHAT_ORDER = ['askgpt5', 'aiapk', 'charart', 'aiwriter'];
const DEFAULT_IMAGE_ORDER = ['aiappgen', 'genimage'];

function envFlag(name) {
  return /^(1|true|yes|on)$/i.test(String(process.env[name] || ''));
}

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const TIMEOUT_MS = num(process.env.AI_TIMEOUT_MS, 45000);

// ── image upload budget ──────────────────────────────────────────────────────
// The endpoints take pictures either as a public URL (query param) or as a
// base64 data: URL. A data: URL in a GET query string does not survive the trip
// (a 120 KB photo became a ~160 KB URL and the request never arrived), so
// base64 goes in a POST body — and the body ceiling is real, measured live:
//
//   POST JSON   5 KB ✔  50 KB ✔  80 KB ✔  100 KB ✘  200 KB ✘  800 KB ✘
//
// Everything above ~80 KB comes back as an HTTP 500 HTML error page, so a
// WhatsApp photo has to be re-encoded to fit before it is sent. sharp is already
// a June dependency; if it is missing the original buffer is used unchanged and
// the chain simply moves on to the next provider.
const MAX_UPLOAD_BYTES = num(process.env.AI_MAX_UPLOAD_BYTES, 80 * 1024);
const UPLOAD_HEADROOM = 8 * 1024; // prompt + JSON envelope + the data: prefix
const IMAGE_BUDGET_BYTES = Math.max(8 * 1024, MAX_UPLOAD_BYTES - UPLOAD_HEADROOM);

/** base64 inflates 3 bytes into 4 characters — budget in characters, not bytes */
function base64Length(byteLength) {
  return Math.ceil(byteLength / 3) * 4;
}

// widest edge, jpeg quality — tried in order until the result fits the budget
const RESIZE_LADDER = [
  [1280, 82],
  [1024, 78],
  [896, 72],
  [768, 68],
  [640, 62],
  [512, 58],
  [448, 52],
  [384, 46],
];

let _sharp;
function getSharp() {
  if (_sharp === undefined) {
    try {
      _sharp = require('sharp');
    } catch {
      _sharp = null;
    }
  }
  return _sharp;
}

/** test seam — lets the suite inject a fake sharp */
function __setSharp(lib) {
  _sharp = lib;
}

/**
 * Shrink a picture so its base64 form fits the upload budget.
 * @param {Buffer} buffer raw image bytes
 * @returns {Promise<{buffer: Buffer, resized: boolean, width?: number, quality?: number}>}
 */
async function fitImageForUpload(buffer) {
  const original = Buffer.from(buffer || []);
  if (base64Length(original.length) <= IMAGE_BUDGET_BYTES) {
    return { buffer: original, resized: false };
  }
  const sharp = getSharp();
  if (!sharp) {
    debug('image is ' + original.length + 'B and sharp is unavailable — sending as-is');
    return { buffer: original, resized: false, oversize: true };
  }
  let smallest = null;
  for (const [width, quality] of RESIZE_LADDER) {
    try {
      const out = await sharp(original)
        .rotate() // honour EXIF orientation before resizing
        .resize({ width, height: width, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality, mozjpeg: true })
        .toBuffer();
      if (!smallest || out.length < smallest.buffer.length) {
        smallest = { buffer: out, resized: true, width, quality };
      }
      if (base64Length(out.length) <= IMAGE_BUDGET_BYTES) return smallest;
    } catch (err) {
      debug('resize at ' + width + 'px failed:', err.message);
      break;
    }
  }
  if (smallest) {
    // resized, but still too big for the upload ceiling — flag it so the caller
    // skips this provider instead of sending a body that will 500
    debug('could not reach the budget; smallest was ' + smallest.buffer.length + 'B');
    return { ...smallest, oversize: true };
  }
  return { buffer: original, resized: false, oversize: true };
}

/** Is this string a picture we have to upload, rather than a public link? */
function isUploadableImage(value) {
  return Buffer.isBuffer(value) || /^data:image\//i.test(String(value || ''));
}

/** Chat providers. `image` = param name that carries the picture, or null. */
const CHAT_PROVIDERS = {
  askgpt5: {
    id: 'askgpt5',
    label: 'AskGPT5',
    path: '/ai/askgpt5',
    promptParam: 'prompt',
    imageParam: 'media',
    imageAcceptsBase64: true,
    model: 'qwen3.5-397b-a17b',
    requestModel: 'qwen3.5-397b-a17b',
    supportsState: true,
  },
  aiapk: {
    id: 'aiapk',
    label: 'AiApp AI',
    path: '/ai/aiapk',
    promptParam: 'prompt',
    imageParam: 'image',
    imageAcceptsBase64: false,
    model: 'AiAppAI',
    // no requestModel: the endpoint 500s on a non-numeric model id and already
    // defaults to model 11, so the param is left off entirely
    supportsState: true,
  },
  charart: {
    id: 'charart',
    label: 'ChatArt',
    path: '/ai/charart',
    promptParam: 'prompt',
    imageParam: 'image',
    imageAcceptsBase64: true,
    extraParams: { mode: 'vision' },
    model: 'gpt-5.5',
    requestModel: 'gpt-5.5',
    supportsState: false,
  },
  aiwriter: {
    id: 'aiwriter',
    label: 'AI Writer',
    path: '/ai/aiwriter-chat',
    promptParam: 'prompt',
    imageParam: null,
    imageAcceptsBase64: false,
    model: 'gpt-4o-mini',
    requestModel: 'gpt-4o-mini',
    supportsState: false,
  },
};

/** Image-generation providers. */
const IMAGE_PROVIDERS = {
  aiappgen: {
    id: 'aiappgen',
    label: 'AiApp Image Generator',
    path: '/ai/aiappgen',
    promptParam: 'prompt',
    responseKind: 'binary', // raw JPEG bytes
  },
  genimage: {
    id: 'genimage',
    label: 'GenImage AI',
    path: '/ai/genimage',
    promptParam: 'prompt',
    responseKind: 'url',
    extraParams: { width: 1024, height: 1024 },
  },
};

// ── pure helpers (unit-tested, no network) ───────────────────────────────────

/** Models sometimes wrap reasoning in <think>…</think>; never show it. */
function stripReasoning(text) {
  return String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

/**
 * Pull the reply out of every response shape these endpoints actually return:
 *   { response: "…" }                      askgpt5 / aiapk / charart
 *   { result: { text: ["…"] } }            aiwriter-chat
 *   { result: { text: "…" } }
 *   { data: { response: "…" } }            (AI4Chat-style envelope)
 *   { message: "…" }                       a few older endpoints
 */
function parseChatResponse(payload) {
  if (!payload) return null;
  if (typeof payload === 'string') return stripReasoning(payload) || null;
  if (payload.status === false || payload.success === false) return null;

  const candidates = [];
  if (typeof payload.response === 'string') candidates.push(payload.response);
  if (typeof payload.text === 'string') candidates.push(payload.text);
  if (typeof payload.answer === 'string') candidates.push(payload.answer);
  if (typeof payload.message === 'string') candidates.push(payload.message);
  if (typeof payload.result === 'string') candidates.push(payload.result);
  if (payload.result && typeof payload.result === 'object') {
    if (Array.isArray(payload.result.text)) candidates.push(payload.result.text.join(''));
    if (typeof payload.result.text === 'string') candidates.push(payload.result.text);
    if (typeof payload.result.response === 'string') candidates.push(payload.result.response);
    if (typeof payload.result.message === 'string') candidates.push(payload.result.message);
  }
  if (payload.data && typeof payload.data === 'object') {
    const nested = parseChatResponse(payload.data);
    if (nested) candidates.push(nested);
  }

  for (const raw of candidates) {
    const text = stripReasoning(raw);
    if (text && isUsableAnswer(text)) return text;
  }
  return null;
}

/**
 * Guard against a provider answering HTTP 200 with an error string instead of a
 * reply ( /ai/gemini does exactly this, and models echo it when a provider is
 * rate-limited ). Returning null makes the chain try the next provider.
 */
const REJECT_PATTERNS = [
  /\bi encountered an error\b/i,
  /\bi'?m sorry,? (?:but )?i (?:can'?t|cannot)\b/i,
  /\binvalid request\b/i,
  /\ban account is now required\b/i,
  /\bsign in or create one\b/i,
  /^\s*(?:error|failed|failure)\b/i,
  /\bplease try again later\b/i,
  /\brate limit\b/i,
  /\bquota\b/i,
  /\bunauthori[sz]ed\b/i,
];

function isUsableAnswer(text) {
  const value = String(text || '').trim();
  if (value.length < 2) return false;
  if (value.length > 8000) return false; // not a chat reply — HTML/JSON dump
  return !REJECT_PATTERNS.some((re) => re.test(value));
}

/** Find an image in a JSON payload: image_url / url / base64 / artifacts[]. */
function pickImageFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const b64 =
    payload.image_base64 ||
    payload.base64 ||
    payload.b64_json ||
    payload.data?.[0]?.b64_json ||
    payload.artifacts?.[0]?.base64;
  if (typeof b64 === 'string' && b64.length > 64) {
    return { base64: b64.replace(/^data:image\/\w+;base64,/, '') };
  }
  const url =
    payload.image_url ||
    payload.image ||
    payload.url ||
    payload.result?.image_url ||
    payload.data?.[0]?.url ||
    payload.artifacts?.[0]?.url;
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) return { url };
  return null;
}

function chatOrder() {
  const raw = String(process.env.AI_PROVIDER_ORDER || '').trim();
  const list = raw
    ? raw.split(',').map((s) => s.trim()).filter((k) => CHAT_PROVIDERS[k])
    : DEFAULT_CHAT_ORDER.slice();
  return list.length ? list : DEFAULT_CHAT_ORDER.slice();
}

function imageOrder() {
  const raw = String(process.env.AI_IMAGE_ORDER || '').trim();
  const list = raw
    ? raw.split(',').map((s) => s.trim()).filter((k) => IMAGE_PROVIDERS[k])
    : DEFAULT_IMAGE_ORDER.slice();
  return list.length ? list : DEFAULT_IMAGE_ORDER.slice();
}

// ── network ──────────────────────────────────────────────────────────────────

function debug(...args) {
  if (envFlag('AI_PROVIDER_DEBUG')) console.log('[aiProviders]', ...args);
}

async function getJson(path, params, timeoutMs) {
  const resp = await axios.get(BASE_URL + path, {
    params,
    timeout: timeoutMs || TIMEOUT_MS,
    headers: { Accept: 'application/json' },
    validateStatus: () => true,
  });
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error('HTTP ' + resp.status);
  }
  return resp.data;
}

/** POST variant — used when a base64 picture has to travel (see MAX_UPLOAD_BYTES). */
async function postJson(path, body, timeoutMs) {
  const resp = await axios.post(BASE_URL + path, body, {
    timeout: timeoutMs || TIMEOUT_MS,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    validateStatus: () => true,
    maxBodyLength: Infinity,
  });
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error('HTTP ' + resp.status);
  }
  return resp.data;
}

/**
 * One chat call on one provider.
 * @param {string} providerId
 * @param {string} prompt
 * @param {{image?: Buffer|string, timeoutMs?: number}} opts
 *        image: a Buffer (WhatsApp media), a data: URL, or a public http(s) URL
 * @returns {Promise<{text: string, provider: string, model?: string}|null>}
 */
async function chatOnce(providerId, prompt, opts = {}) {
  const provider = CHAT_PROVIDERS[providerId];
  if (!provider) return null;
  let image = opts.image || null;
  if (image && !provider.imageParam) return null; // provider has no vision support

  const params = { [provider.promptParam]: prompt, ...(provider.extraParams || {}) };
  if (provider.requestModel) params.model = provider.requestModel;
  let postBody = null;

  if (image) {
    if (!provider.imageAcceptsBase64 && isUploadableImage(image)) {
      debug(providerId, 'skipped: rejects base64 images');
      return null;
    }
    if (Buffer.isBuffer(image) || image instanceof Uint8Array) {
      const fitted = await fitImageForUpload(image);
      if (fitted.oversize) {
        debug(providerId, 'skipped: image too large to upload (' + fitted.buffer.length + 'B)');
        return null;
      }
      params[provider.imageParam] = 'data:image/jpeg;base64,' + fitted.buffer.toString('base64');
      postBody = { ...params };
    } else {
      params[provider.imageParam] = String(image);
      // a large data: URL cannot go in a query string either
      if (isUploadableImage(image) && String(image).length > UPLOAD_HEADROOM * 2) {
        postBody = { ...params };
      }
    }
  }

  try {
    const data = postBody
      ? await postJson(provider.path, postBody, opts.timeoutMs)
      : await getJson(provider.path, params, opts.timeoutMs);
    const text = parseChatResponse(data);
    if (!text) {
      debug(providerId, 'no usable text in response');
      return null;
    }
    return { text, provider: provider.id, model: data.model || provider.model };
  } catch (err) {
    debug(providerId, 'failed:', err.message);
    return null;
  }
}

/**
 * Walk the chat chain until one provider answers.
 * @returns {Promise<{text: string, provider: string, model?: string}|null>}
 */
async function chat(prompt, opts = {}) {
  if (envFlag('AI_DISABLE_PREXZY')) return null;
  if (!prompt || !String(prompt).trim()) return null;
  const only = opts.provider && CHAT_PROVIDERS[opts.provider] ? [opts.provider] : null;
  for (const id of only || chatOrder()) {
    const result = await chatOnce(id, prompt, opts);
    if (result) return result;
  }
  return null;
}

/**
 * Walk the image chain until one provider returns picture bytes.
 * @returns {Promise<{buffer: Buffer, provider: string}|null>}
 */
async function image(prompt, opts = {}) {
  if (envFlag('AI_DISABLE_PREXZY')) return null;
  if (!prompt || !String(prompt).trim()) return null;
  const timeoutMs = opts.timeoutMs || num(process.env.AI_IMAGE_TIMEOUT_MS, 120000);
  const only = opts.provider && IMAGE_PROVIDERS[opts.provider] ? [opts.provider] : null;

  for (const id of only || imageOrder()) {
    const provider = IMAGE_PROVIDERS[id];
    if (!provider) continue;
    try {
      const params = { [provider.promptParam]: prompt, ...(provider.extraParams || {}) };
      const resp = await axios.get(BASE_URL + provider.path, {
        params,
        timeout: timeoutMs,
        responseType: 'arraybuffer',
        validateStatus: () => true,
      });
      if (resp.status < 200 || resp.status >= 300) throw new Error('HTTP ' + resp.status);

      const contentType = String(resp.headers?.['content-type'] || '');
      const body = Buffer.from(resp.data);

      // raw image bytes (aiappgen)
      if (/^image\//i.test(contentType) || (provider.responseKind === 'binary' && body.length > 1024)) {
        if (body.length > 2048) return { buffer: body, provider: provider.id };
        throw new Error('suspiciously small image (' + body.length + ' bytes)');
      }

      // JSON envelope holding either a url or base64 (genimage)
      let payload;
      try {
        payload = JSON.parse(body.toString('utf8'));
      } catch {
        throw new Error('unparseable response');
      }
      const found = pickImageFromPayload(payload);
      if (!found) throw new Error('no image in response');
      if (found.base64) {
        const buf = Buffer.from(found.base64, 'base64');
        if (buf.length > 2048) return { buffer: buf, provider: provider.id };
        throw new Error('suspiciously small image (' + buf.length + ' bytes)');
      }
      const dl = await axios.get(found.url, {
        timeout: timeoutMs,
        responseType: 'arraybuffer',
        maxContentLength: 25 * 1024 * 1024,
        validateStatus: () => true,
      });
      if (dl.status !== 200) throw new Error('image download HTTP ' + dl.status);
      const buf = Buffer.from(dl.data);
      if (buf.length < 2048) throw new Error('suspiciously small image (' + buf.length + ' bytes)');
      return { buffer: buf, provider: provider.id };
    } catch (err) {
      debug(id, 'image failed:', err.message);
    }
  }
  return null;
}

/** Chat providers as menu entries, for `.chatbot model`. */
function chatModels() {
  return Object.values(CHAT_PROVIDERS).map((p) => ({
    key: p.id,
    name: p.label,
    icon: p.imageParam ? '🖼️' : '💬',
    category: 'text',
    vision: !!p.imageParam,
    provider: 'prexzy',
  }));
}

/** Health check — used by `node utils/aiProviders.js` on the VPS. */
async function probe() {
  const report = [];
  for (const id of Object.keys(CHAT_PROVIDERS)) {
    const started = Date.now();
    const r = await chatOnce(id, 'Reply with exactly: OK');
    report.push({
      kind: 'chat',
      id,
      ok: !!r,
      ms: Date.now() - started,
      detail: r ? r.text.slice(0, 40) : 'no usable reply',
    });
  }
  for (const id of Object.keys(IMAGE_PROVIDERS)) {
    const started = Date.now();
    const r = await image('a red square', { timeoutMs: 150000, provider: id }).then(
      (res) => res || null,
      () => null
    );
    report.push({
      kind: 'image',
      id,
      ok: !!(r && r.buffer?.length),
      ms: Date.now() - started,
      detail: r && r.buffer ? r.buffer.length + ' bytes' : 'no image',
    });
  }
  return report;
}

module.exports = {
  BASE_URL,
  chat,
  chatOnce,
  image,
  chatModels,
  probe,
  fitImageForUpload,
  isUploadableImage,
  MAX_UPLOAD_BYTES,
  IMAGE_BUDGET_BYTES,
  __setSharp,
  // exported for tests
  CHAT_PROVIDERS,
  IMAGE_PROVIDERS,
  parseChatResponse,
  pickImageFromPayload,
  isUsableAnswer,
  chatOrder,
  imageOrder,
};

// CLI: `node utils/aiProviders.js` probes every provider and prints a table.
if (require.main === module) {
  (async () => {
    console.log('Probing Prexzy providers at ' + BASE_URL + ' …\n');
    const rows = await probe();
    for (const r of rows) {
      console.log(
        `  ${r.ok ? '✔' : '✘'} ${r.kind.padEnd(5)} ${r.id.padEnd(10)} ${String(r.ms).padStart(7)}ms  ${r.detail}`
      );
    }
    const ok = rows.filter((r) => r.ok).length;
    console.log(`\n${ok}/${rows.length} providers responding`);
    process.exit(ok > 0 ? 0 : 1);
  })();
}
