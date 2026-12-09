/**
 * API Integration Utilities
 */

const axios = require('axios');
const https = require('https');

// YouTube responses can exceed Node's default 16 KiB header limit. Restrict
// the larger limit to YouTube requests used by yt-search.
const YOUTUBE_MAX_HEADER_SIZE = 64 * 1024;
const originalHttpsRequest = https.request;
if (!originalHttpsRequest.__juneYoutubeHeaderLimit) {
  const requestWithYoutubeHeaderLimit = function (options, ...args) {
    if (options && typeof options === 'object' && !(options instanceof URL)) {
      const hostname = String(options.hostname || options.host || '')
        .replace(/:\d+$/, '')
        .toLowerCase();
      if (hostname === 'youtube.com' || hostname.endsWith('.youtube.com')) {
        options = {
          ...options,
          maxHeaderSize: Math.max(Number(options.maxHeaderSize) || 0, YOUTUBE_MAX_HEADER_SIZE),
        };
      }
    }
    return originalHttpsRequest.call(this, options, ...args);
  };
  Object.defineProperty(requestWithYoutubeHeaderLimit, '__juneYoutubeHeaderLimit', { value: true });
  https.request = requestWithYoutubeHeaderLimit;
}

const api = axios.create({
  timeout: 30000,
  headers: {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
  }
});

const DOWNLOAD_HEADERS = {
  timeout: 60000,
  headers: {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Accept': 'application/json, text/plain, */*'
  }
};
const APISSUPREME_MEDIA_API_BASE = 'https://apissupreme.vercel.app/media';
const APISSUPREME_MEDIA_API_KEY = 'supreme';

// Pulls the 11-char video ID out of any YouTube URL (or accepts a bare ID)
const extractYouTubeId = (input) => {
  if (!input) return null;
  const s = String(input).trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  const m = s.match(
    /(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/|v\/)|music\.youtube\.com\/watch\?(?:.*&)?v=)([\w-]{11})/
  );
  return m ? m[1] : null;
};

const safeErrorMessage = (error) => {
  const message = typeof error === 'string'
    ? error
    : error?.message || error?.code || 'Unknown error';
  return String(message)
    .replace(/file:\/\/\/[^\s"'<>)]*/gi, '[local path]')
    .replace(/\/(?:root|home|tmp|var|workspace|app|mnt|opt|usr|srv|run|etc)\/[^\s"'<>)]*/gi, '[local path]')
    .replace(/[A-Za-z]:\\[^\s"'<>)]*/g, '[local path]')
    .slice(0, 240);
};

// ─── NVIDIA NIM (build.nvidia.com) config ───────────────────────
const NVIDIA_BASE_URL = 'https://integrate.api.nvidia.com/v1/chat/completions';
const NVIDIA_DEFAULT_MODEL = 'nvidia/nemotron-nano-12b-v2-vl';

function getNvidiaApiKey() {
  const key = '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';
  if (!key) {
    throw new Error(
      'NVIDIA_API_KEY is not set. Get a free key at https://build.nvidia.com and add it to your environment secrets.'
    );
  }
  return key;
}

async function callNvidia({ messages, model, maxTokens, temperature, timeoutMs }) {
  const { data } = await axios.post(
    NVIDIA_BASE_URL,
    {
      model: model || NVIDIA_DEFAULT_MODEL,
      messages,
      max_tokens: maxTokens ?? 2048,
      temperature: temperature ?? 0.7,
      top_p: 0.95,
      stream: false,
    },
    {
      headers: {
        Authorization: `Bearer ${getNvidiaApiKey()}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      timeout: timeoutMs ?? 90000,
    }
  );

  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error('Empty response from NVIDIA API');
  return typeof content === 'string'
    ? content
    : content.map(c => (typeof c === 'string' ? c : c.text || '')).join('');
}

const tryRequest = async (getter, attempts = 3) => {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await getter();
    } catch (err) {
      lastError = err;
      if (attempt < attempts) await new Promise(r => setTimeout(r, 1000 * attempt));
    }
  }
  throw lastError;
};

const getYouTubeMediaDownload = async (youtubeUrl, mediaType) => {
  const id = extractYouTubeId(youtubeUrl);
  if (!id) throw new Error('invalid YouTube URL / video ID');

  const normalizedUrl = /^https?:\/\//i.test(String(youtubeUrl).trim())
    ? String(youtubeUrl).trim()
    : `https://youtube.com/watch?v=${id}`;
  const route = mediaType === 'audio' ? 'ytmp3' : 'ytmp4';

  try {
    const response = await tryRequest(() =>
      axios.get(`${APISSUPREME_MEDIA_API_BASE}/${route}`, {
        ...DOWNLOAD_HEADERS,
        params: { apikey: APISSUPREME_MEDIA_API_KEY, url: normalizedUrl },
      }),
      2
    );
    const data = response?.data;
    const result = data?.result && typeof data.result === 'object' ? data.result : {};
    const nested = data?.data && typeof data.data === 'object' ? data.data : {};
    const download = [
      data?.downloadUrl, data?.download, data?.url,
      typeof data?.result === 'string' ? data.result : null,
      result.downloadUrl, result.download, result.url,
      nested.downloadUrl, nested.download, nested.url,
    ].find(value => typeof value === 'string' && /^https?:\/\//i.test(value));
    if (data?.status === false || data?.success === false || !download) {
      throw new Error(data?.error || data?.message || `Supreme ${route} returned no download URL`);
    }
    return {
      download,
      title: data?.title || data?.name || result.title || nested.title || null,
      thumbnail: data?.thumbnail || result.thumbnail || nested.thumbnail || null,
      duration: data?.duration ?? result.duration ?? nested.duration,
      source: 'apissupreme',
    };
  } catch (error) {
    throw new Error(`Supreme YouTube ${mediaType} download failed: ${error?.message || error}`);
  }
};

const APIs = {

  safeErrorMessage,

  // ─── AI & Tools ──────────────────────────────────────────────

  generateImage: async (prompt) => {
    try {
      const response = await api.get('https://api.siputzx.my.id/api/ai/stablediffusion', { params: { prompt } });
      return response.data;
    } catch {
      throw new Error('Failed to generate image');
    }
  },

  chatAI: async (text) => {
    try {
      const response = await api.get(`https://api.shizo.top/ai/gpt?apikey=shizo&query=${encodeURIComponent(text)}`);
      if (response.data?.msg) return { msg: response.data.msg };
      return response.data;
    } catch {
      throw new Error('Failed to get AI response');
    }
  },

  nvidiaChat: async (prompt, opts = {}) => {
    const { model, system, maxTokens, temperature, timeoutMs } = opts;
    const messages = [];
    if (system) messages.push({ role: 'system', content: system });
    messages.push({ role: 'user', content: prompt });
    return callNvidia({ messages, model, maxTokens, temperature, timeoutMs });
  },

  nvidiaVision: async (prompt, image, opts = {}) => {
    const { model, maxTokens, temperature, timeoutMs } = opts;

    let imageUrl;
    if (Buffer.isBuffer(image)) {
      const b64 = image.toString('base64');
      imageUrl = `data:image/jpeg;base64,${b64}`;
    } else if (typeof image === 'string') {
      imageUrl = image;
    } else {
      throw new Error('nvidiaVision(): image must be a Buffer or URL string');
    }

    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt || 'Describe this image in detail.' },
          { type: 'image_url', image_url: { url: imageUrl } },
        ],
      },
    ];

    return callNvidia({ messages, model, maxTokens, temperature, timeoutMs });
  },

  // ─── NVIDIA FLUX image generation (OpenAI-compatible NIM images endpoint) ─
  // Returns a Buffer (JPEG/PNG) on success, or null on failure.
  nvidiaImage: async (prompt, opts = {}) => {
    const { width = 1024, height = 1024, timeoutMs = 120000, model } = opts;
    try {
      const resp = await axios.post(
        'https://ai.api.nvidia.com/v1/genai/black-forest-labs/flux.1-dev',
        { prompt, width, height },
        {
          headers: {
            Authorization: `Bearer ${getNvidiaApiKey()}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          timeout: timeoutMs,
        }
      );
      const artifacts = resp.data?.artifacts || resp.data?.images || resp.data?.data;
      const first = Array.isArray(artifacts) ? artifacts[0] : artifacts;
      const b64 = first?.base64 || first?.b64 || resp.data?.b64;
      if (b64 && typeof b64 === 'string') return Buffer.from(b64, 'base64');
      // OpenAI-compatible shape: data[0].b64_json
      const openaiB64 = resp.data?.data?.[0]?.b64_json;
      if (openaiB64) return Buffer.from(openaiB64, 'base64');
      // URL result — download it
      const url = first?.url || first?.image_url || resp.data?.url;
      if (url && typeof url === 'string') {
        const img = await axios.get(url, { responseType: 'arraybuffer', timeout: timeoutMs });
        if (img.data && img.data.length) return Buffer.from(img.data);
      }
      return null;
    } catch (err) {
      console.error('[NVIDIA FLUX]', err.message);
      return null;
    }
  },

  // ─── Free image fallback (Pollinations — returns raw image bytes, no key) ─
  pollinationsImage: async (prompt, opts = {}) => {
    const { width = 1024, height = 1024, timeoutMs = 60000 } = opts;
    try {
      const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=${width}&height=${height}&nologo=true`;
      const img = await axios.get(url, { responseType: 'arraybuffer', timeout: timeoutMs });
      if (img.data && img.data.length) return Buffer.from(img.data);
      return null;
    } catch (err) {
      console.error('[Pollinations]', err.message);
      return null;
    }
  },

  translate: async (text, to = 'en') => {
    try {
      const response = await api.get('https://api.siputzx.my.id/api/tools/translate', { params: { text, to } });
      const translated =
        response.data?.data?.translatedText ||
        response.data?.translatedText ||
        response.data?.result ||
        response.data?.translation;
      if (!translated) throw new Error('No translation returned');
      return { translation: translated };
    } catch {
      throw new Error('Translation failed');
    }
  },

  wikiSearch: async (query) => {
    try {
      const response = await api.get(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(query)}`);
      return response.data;
    } catch {
      throw new Error('Wikipedia search failed');
    }
  },

  shortenUrl: async (url) => {
    try {
      const response = await api.get('https://tinyurl.com/api-create.php', { params: { url } });
      return response.data;
    } catch {
      throw new Error('Failed to shorten URL');
    }
  },

  screenshotWebsite: async (url) => {
    try {
      const response = await axios.get(`https://eliteprotech-apis.zone.id/ssweb?url=${encodeURIComponent(url)}`, {
        timeout: 30000,
        responseType: 'arraybuffer',
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
      });
      if (response.headers['content-type']?.includes('image')) return Buffer.from(response.data);
      try {
        const data = JSON.parse(Buffer.from(response.data).toString());
        return data.url || data.data?.url || data.image;
      } catch {
        return Buffer.from(response.data);
      }
    } catch {
      throw new Error('Failed to take screenshot');
    }
  },

  textToSpeech: async (text) => {
    try {
      const response = await axios.get(`https://www.laurine.site/api/tts/tts-nova?text=${encodeURIComponent(text)}`, {
        timeout: 30000,
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
      });
      const d = response.data;
      if (!d) throw new Error('Empty response');
      if (typeof d === 'string' && d.startsWith('http')) return d;
      const src = d.data || d;
      if (src.URL) return src.URL;
      if (src.url) return src.url;
      if (src.MP3) return `https://ttsmp3.com/created_mp3_ai/${src.MP3}`;
      if (src.mp3) return `https://ttsmp3.com/created_mp3_ai/${src.mp3}`;
      throw new Error('Invalid API response structure');
    } catch (error) {
      throw new Error(`Failed to generate speech: ${error.message}`);
    }
  },

  // ─── Random Content ───────────────────────────────────────────

  getMeme: async () => {
    try {
      const response = await api.get('https://meme-api.com/gimme');
      return response.data;
    } catch {
      throw new Error('Failed to fetch meme');
    }
  },

  getQuote: async () => {
    try {
      const response = await api.get('https://zenquotes.io/api/random');
      const item = Array.isArray(response.data) ? response.data[0] : response.data;
      return { content: item.q, author: item.a };
    } catch {
      throw new Error('Failed to fetch quote');
    }
  },

  getJoke: async () => {
    try {
      const response = await api.get('https://official-joke-api.appspot.com/random_joke');
      return response.data;
    } catch {
      throw new Error('Failed to fetch joke');
    }
  },

  getWeather: async (city) => {
    try {
      const response = await api.get('https://api.siputzx.my.id/api/tools/weather', { params: { city } });
      return response.data;
    } catch {
      throw new Error('Failed to fetch weather');
    }
  },

  getSupremeYouTubeAudioByUrl: async (youtubeUrl) => getYouTubeMediaDownload(youtubeUrl, 'audio'),
  getSupremeYouTubeVideoByUrl: async (youtubeUrl) => getYouTubeMediaDownload(youtubeUrl, 'video'),

  // Download an audio URL returned by one of the YouTube audio APIs.
  // Returns a Buffer so callers can send the media or convert it locally.
  downloadAudioBuffer: async (audioUrl, options = {}) => {
    if (!audioUrl || typeof audioUrl !== 'string') {
      throw new Error('audio download URL is missing');
    }

    const timeout = Number(options.timeout) > 0 ? Number(options.timeout) : 600000;
    const response = await axios.get(audioUrl, {
      responseType: 'arraybuffer',
      timeout,
      headers: DOWNLOAD_HEADERS.headers,
      maxContentLength: Infinity,
      maxBodyLength: Infinity,
    });

    const buffer = Buffer.from(response.data || []);
    if (!buffer.length) throw new Error('audio download returned an empty file');
    return buffer;
  },

  // ─── Social Media Download ────────────────────────────────────

  igDownload: async (url) => {
    try {
      const response = await api.get('https://api.siputzx.my.id/api/d/igdl', { params: { url } });
      return response.data;
    } catch {
      throw new Error('Failed to download Instagram content');
    }
  },

  getTikTokDownload: async (url) => {
    try {
      const response = await axios.get(`https://api.siputzx.my.id/api/d/tiktok?url=${encodeURIComponent(url)}`, {
        timeout: 15000,
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
      });
      if (response.data?.status && response.data?.data) {
        const d = response.data.data;
        const videoUrl =
          d.urls?.[0] ||
          d.video_url ||
          d.url ||
          d.download_url ||
          null;
        const title = d.metadata?.title || 'TikTok Video';
        return { videoUrl, title };
      }
      throw new Error('Invalid API response');
    } catch {
      throw new Error('TikTok download failed');
    }
  },

  getKnightTikTokByUrl: async (url) => {
    const response = await tryRequest(() => axios.get(
      'https://knightbotapi.stream/api/download/tiktok',
      { ...DOWNLOAD_HEADERS, params: { apikey: 'knight', url } }
    ), 2);
    const data = response?.data;
    const result = data?.result;
    if (!data?.success || !result) throw new Error('KnightBot TikTok returned an invalid response');

    const explicitVideo = [result.video_url, result.video, result.hdplay, result.play, result.wmplay]
      .find(value => typeof value === 'string' && /^https?:\/\//i.test(value));
    const download = [result.download, result.dl_url, result.dl]
      .find(value => typeof value === 'string' && /^https?:\/\//i.test(value));
    let downloadLooksLikeAudio = false;
    if (download) {
      let normalized = download;
      try { normalized = decodeURIComponent(download); } catch (_) {}
      downloadLooksLikeAudio = /mime_type=audio_|\.mp3(?:[?#]|$)/i.test(normalized);
    }
    const videoUrl = explicitVideo || (downloadLooksLikeAudio ? null : download);
    const images = Array.isArray(result.images)
      ? result.images.filter(value => typeof value === 'string' && /^https?:\/\//i.test(value))
      : [];

    if (!videoUrl && images.length === 0) throw new Error('KnightBot TikTok returned no media URL');
    return { videoUrl, images, title: result.title || null, source: 'knightbot' };
  },

  // ─── Stalker Profiles ──────────────────────────────────────────
  stalkGitHub: async (username) => {
    const res = await api.get('https://apis.xwolf.space/api/stalk/github', { params: { username }, timeout: 20000 });
    const raw = res.data;
    const d = raw?.result || raw?.data || raw;
    if (!d || (!d.login && !d.username)) throw new Error('User not found on GitHub');
    return raw;
  },

  stalkInstagram: async (username) => {
    const res = await api.get(globalThis._apiOverrides?.['igstalk'] || 'https://api.giftedtech.co.ke/api/stalk/igstalk', {
      params: { apikey: 'gifted', username }, timeout: 20000
    });
    if (!res.data?.success || !res.data?.result) throw new Error('User not found');
    return res.data.result;
  },

  stalkIp: async (address) => {
    const res = await api.get(globalThis._apiOverrides?.['ipstalk'] || 'https://api.giftedtech.co.ke/api/stalk/ipstalk', {
      params: { apikey: 'gifted', address }, timeout: 20000
    });
    if (!res.data?.success || !res.data?.result) throw new Error('Could not retrieve IP information');
    return res.data.result;
  },

  stalkNpm: async (packagename) => {
    const res = await api.get(globalThis._apiOverrides?.['npmstalk'] || 'https://api.giftedtech.co.ke/api/stalk/npmstalk', {
      params: { apikey: 'gifted', packagename }, timeout: 25000
    });
    if (!res.data?.success || !res.data?.result) throw new Error('Package not found on NPM');
    return res.data.result;
  },

  stalkTikTok: async (username) => {
    try {
      const res = await api.get('https://apis.xwolf.space/api/stalk/tiktok', { params: { username }, timeout: 15000 });
      const d = res.data;
      if (d?.success && d?.username) {
        return {
          name: d.nickname || d.username, username: d.username, bio: d.bio || 'N/A',
          avatar: d.avatar || null, followers: d.followers ?? 0, following: d.following ?? 0,
          likes: d.likes ?? 0, videos: d.videos ?? null, verified: d.verified ?? false,
          private: d.privateAccount ?? false, profileUrl: d.profileUrl || null, source: 'xwolf'
        };
      }
    } catch {}
    const res = await api.get('https://api.giftedtech.co.ke/api/stalk/tiktokstalk', {
      params: { apikey: 'gifted', username }, timeout: 20000
    });
    if (!res.data?.success || !res.data?.result) throw new Error('User not found');
    const d = res.data.result;
    return {
      name: d.name || d.username, username: d.username || username, bio: d.bio || 'N/A',
      avatar: d.avatar || null, followers: d.followers ?? 0, following: d.following ?? 0,
      likes: d.likes ?? 0, videos: null, verified: d.verified ?? false,
      private: d.private ?? false, profileUrl: d.website?.link || null, source: 'gifted'
    };
  },

  stalkTwitter: async (username) => {
    const res = await api.get(globalThis._apiOverrides?.['twitterstalk'] || 'https://api.giftedtech.co.ke/api/stalk/twitterstalk', {
      params: { apikey: 'gifted', username }, timeout: 25000
    });
    if (!res.data?.success || !res.data?.result) throw new Error('User not found or Twitter API unavailable');
    return res.data.result;
  },

  stalkWachannel: async (url) => {
    const res = await api.get('https://api.giftedtech.co.ke/api/stalk/wachannel', {
      params: { apikey: 'gifted', url }, timeout: 20000
    });
    if (!res.data?.success || !res.data?.result) throw new Error('Channel not found or invalid URL');
    return res.data.result;
  },

};

APIs.NVIDIA_DEFAULT_MODEL = NVIDIA_DEFAULT_MODEL;
APIs.NVIDIA_BASE_URL = NVIDIA_BASE_URL;
APIs.getNvidiaApiKey = getNvidiaApiKey;
APIs.extractYouTubeId = extractYouTubeId;
module.exports = APIs;
