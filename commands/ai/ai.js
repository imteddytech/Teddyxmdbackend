// ai.js — Apix AI endpoints (apix.wolvarex.com)
// Set APIX_KEY in .env

const MODELS = [
  { name: 'gpt',         path: 'gpt',         description: 'Chat with GPT' },
  { name: 'claude',      path: 'claude',      description: 'Chat with Claude-style AI' },
  { name: 'mistral',     path: 'mistral',     description: 'Chat with Mistral' },
  { name: 'gemini',      path: 'gemini',      description: 'Chat with Gemini' },
  { name: 'deepseek',    path: 'deepseek',    description: 'Chat with DeepSeek' },
  { name: 'venice',      path: 'venice',      description: 'Chat with Venice AI' },
  { name: 'groq',        path: 'groq',        description: 'Chat with Groq (fast inference)' },
  { name: 'cohere',      path: 'cohere',      description: 'Chat with Cohere' },
  { name: 'llama',       path: 'llama',       description: "Chat with LLaMA (Meta's open model)" },
  { name: 'mixtral',     path: 'mixtral',     description: 'Chat with Mixtral' },
  { name: 'phi',         path: 'phi',         description: "Chat with Phi (Microsoft's model)" },
  { name: 'qwen',        path: 'qwen',        description: "Chat with Qwen (Alibaba's model)" },
  { name: 'falcon',      path: 'falcon',      description: "Chat with Falcon (TII's model)" },
  { name: 'vicuna',      path: 'vicuna',      description: 'Chat with Vicuna' },
  { name: 'openchat',    path: 'openchat',    description: 'Chat with OpenChat' },
  { name: 'wizard',      path: 'wizard',      description: 'Chat with WizardLM' },
  { name: 'zephyr',      path: 'zephyr',      description: 'Chat with Zephyr' },
  { name: 'codellama',   path: 'codellama',   description: 'Chat with CodeLlama (code AI)' },
  { name: 'starcoder',   path: 'starcoder',   description: 'Chat with StarCoder (code generation)' },
  { name: 'dolphin',     path: 'dolphin',     description: 'Chat with Dolphin' },
  { name: 'nous',        path: 'nous',        description: 'Chat with Nous Hermes' },
  { name: 'openhermes',  path: 'openhermes',  description: 'Chat with OpenHermes' },
  { name: 'neural',      path: 'neural',      description: 'Chat with NeuralChat' },
  { name: 'solar',       path: 'solar',       description: 'Chat with Solar' },
  { name: 'yi',          path: 'yi',          description: 'Chat with Yi (bilingual model)' },
  { name: 'tinyllama',   path: 'tinyllama',   description: 'Chat with TinyLlama' },
  { name: 'orca',        path: 'orca',        description: 'Chat with Orca' },
  { name: 'command',     path: 'command',     description: 'Chat with Command R by Cohere' },
  { name: 'nemotron',    path: 'nemotron',    description: "Chat with Nemotron (NVIDIA's model)" },
  { name: 'internlm',    path: 'internlm',    description: 'Chat with InternLM' },
  { name: 'chatglm',     path: 'chatglm',     description: 'Chat with ChatGLM (bilingual)' },
  { name: 'blackbox',    path: 'blackbox',    description: 'Chat with Blackbox AI (coding assistant)' },
  { name: 'replit',      path: 'replit',      description: 'Chat with Replit (coding assistant)' },
  { name: 'notegpt',     path: 'notegpt',     description: 'Chat with NoteGPT' },
  { name: 'notegpt-deepseek', path: 'notegpt-deepseek', description: 'Chat with NoteGPT DeepSeek' },
];

function cleanResult(r) {
  if (r == null) return '';
  if (typeof r === 'string') return r.trim();
  if (typeof r === 'object') {
    const v = r.response || r.message || r.text || r.answer || r.content || r.result;
    if (v) return cleanResult(v);
    return JSON.stringify(r, null, 2);
  }
  return String(r).trim();
}

async function askApix(path, q) {
  const key = process.env.APIX_KEY || 'wxa_f_dae028d023';
  const url = `https://apix.wolvarex.com/api/ai/${path}?q=${encodeURIComponent(q)}${key ? `&key=${encodeURIComponent(key)}` : ''}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data.status === false || data.success === false) {
      throw new Error(data.message || data.error || 'API error');
    }
    const out = cleanResult(data.result);
    if (!out) throw new Error('Empty response');
    return out;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = MODELS.map((m) => ({
  name: m.name,
  aliases: [],
  category: 'ai',
  description: m.description,
  usage: `.${m.name} <question>`,
  async execute(sock, msg, args, extra) {
    const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    const quotedText = quoted?.conversation || quoted?.extendedTextMessage?.text || '';
    const q = args.join(' ').trim() || quotedText;

    if (!q) return extra.reply(`Usage: .${m.name} <question>`);

    try {
      await extra.react('⏳');
      const answer = await askApix(m.path, q);
      await sock.sendMessage(msg.key.remoteJid, { text: answer }, { quoted: msg });
      await extra.react('✅');
    } catch (err) {
      console.error(`[${m.name}]`, err.message);
      await extra.react('❌');
    }
  },
}));
