module.exports = {
  PORT: process.env.PORT || 3000,
  NODE_ENV: process.env.NODE_ENV || 'production',

  ADMIN: {
    EMAIL: process.env.ADMIN_EMAIL || '',
    PASSWORD: process.env.ADMIN_PASSWORD || ''
  },

  HEROKU_API_KEY: process.env.HEROKU_API_KEY || '',
  MONGODB_URI: process.env.MONGODB_URI || '',
  PAYSTACK_SECRET_KEY: process.env.PAYSTACK_SECRET_KEY || '',

  // Brevo SMTP. The password remains a Heroku Config Var; never commit it.
  SMTP_HOST: process.env.SMTP_HOST || 'smtp-relay.brevo.com',
  SMTP_PORT: Number(process.env.SMTP_PORT || 587),
  SMTP_SECURE: process.env.SMTP_SECURE || 'false',
  SMTP_USER: process.env.SMTP_USER || 'c4b53d001@smtp-brevo.com',
  SMTP_PASS: process.env.SMTP_PASS || '',
  // Set this to the sender address verified in your Brevo account.
  SMTP_FROM: process.env.SMTP_FROM || '',

  // Manual international M-Pesa collection destination
  MPESA_RECEIVER_PHONE: process.env.MPESA_RECEIVER_PHONE || '254799963583',
  MPESA_RECEIVER_NAME: process.env.MPESA_RECEIVER_NAME || 'Wycliffe Kibet',

  // ---------------- Binance Pay — MANUAL + LIVE ----------------
  // NO Binance API. User sends USDT to your ID / Email, uploads receipt,
  // you Approve / Reject on Telegram. Approval NEVER expires.
  BINANCE_PAY_ENABLED: true,
  BINANCE_PAY_COMING_SOON: false,
  BINANCE_PAY_MODE: 'manual',
  BINANCE_PAY_CURRENCY: process.env.BINANCE_PAY_CURRENCY || 'USDT',

  // Your Binance ID and Email to receive USDT
  // Set these in Heroku Config Vars
  BINANCE_PAY_UID: process.env.BINANCE_PAY_UID || '',
  BINANCE_PAY_EMAIL: process.env.BINANCE_PAY_EMAIL || '',
  BINANCE_PAY_ID: process.env.BINANCE_PAY_UID || '',

  BINANCE_PAY_MINIMUM_USD: Number(process.env.BINANCE_PAY_MINIMUM_USD || 0.4),
  BINANCE_PAY_MINIMUM_COINS: Number(process.env.BINANCE_PAY_MINIMUM_COINS || 10),
  // Approval never expires - do not use this to block approve/reject
  BINANCE_PAY_APPROVAL_EXPIRES: false,
  BINANCE_PAY_EXPIRES_AT: null,

  // ---------------- Telegram — Admin Approval ----------------
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN || '',
  TELEGRAM_ADMIN_CHAT_ID: process.env.TELEGRAM_ADMIN_CHAT_ID || '',
  TELEGRAM_ENABLED: true,

  PUBLIC_URL: process.env.PUBLIC_URL || '',
  SESSION_SECRET: process.env.SESSION_SECRET || '',

  DEPLOY_COST_COINS: Number(process.env.DEPLOY_COST_COINS || 10),
  KES_PER_10_COINS: Number(process.env.KES_PER_10_COINS || 50),
  USD_PER_10_COINS: Number(process.env.USD_PER_10_COINS || 0.4),
  PAYSTACK_USD_MINIMUM: Number(process.env.PAYSTACK_USD_MINIMUM || 2),

  SUPPORT_WHATSAPP: process.env.SUPPORT_WHATSAPP || '254799963583',
  SUPPORT_WELCOME_MESSAGE: process.env.SUPPORT_WELCOME_MESSAGE || 'Hello, this is TEDDY-XMD assistant. How can I help you?',

  PAIRING_WEBSITE_URL:
    process.env.PAIRING_WEBSITE_URL ||
    'https://teddyxmdpair-60b69f1c4cee.herokuapp.com/',

  // Every bot uses its own repository app.json and pairing service.
  // Session variables differ between projects; sessionEnvKey maps them safely.
  BOT_REPOSITORIES: {
    'teddy-xmd-ultra': {
      name: 'TEDDY-XMD', repoUrl: 'https://github.com/Teddyxmd/TEDDY-XMD', branch: 'main',
      pairingUrl: 'https://teddyxmdpair-60b69f1c4cee.herokuapp.com/', sessionEnvKey: 'SESSION_ID',
      description: 'TEDDY-XMD WhatsApp bot · session ID only'
    },
    'june-ultra': {
      name: 'JUNE ULTRA', repoUrl: 'https://github.com/Vinpink2/June-Ultra', branch: 'main',
      pairingUrl: 'https://pair-junex.onrender.com/', sessionEnvKey: 'SESSION_ID', description: 'June Ultra WhatsApp bot'
    },
    'cypherx': {
      name: 'CYPHERX BOT', repoUrl: 'https://github.com/TristanCage/CypherX', branch: 'main',
      pairingUrl: 'https://pair.cypherx.site/', sessionEnvKey: 'SESSION_ID', description: 'CypherX WhatsApp bot'
    },
    'toxic-md': {
      name: 'TOXIC-MD', repoUrl: 'https://github.com/xhclintohn/Toxic-MD', branch: 'main',
      pairingUrl: 'https://toxicx.tech/pairing', sessionEnvKey: 'SESSION', description: 'Toxic-MD multi-device WhatsApp bot'
    },
    'ali-md': {
      name: 'ALI-MD', repoUrl: 'https://github.com/ALI-INXIDE/ALI-MD', branch: 'main',
      pairingUrl: 'https://stark-pair-nine.vercel.app/', sessionEnvKey: 'SESSION_ID', description: 'ALI-MD multi-device WhatsApp bot'
    },
    'bwm-xmd-go-v2': {
      name: 'BWM XMD GO V2', repoUrl: 'https://github.com/Bwmxmdgo/BWM-XMD-GO-V2', branch: 'main',
      pairingUrl: 'https://git.bwmxmd.co.ke/pair', sessionEnvKey: 'SESSION', description: 'BWM XMD WhatsApp bot'
    },
    'geston-md': {
      name: 'GESTON-MD', repoUrl: 'https://github.com/gestontech/Geston-MD', branch: 'main',
      pairingUrl: 'https://gestontech.online/pairing', sessionEnvKey: 'SESSION', description: 'Geston-MD multi-device WhatsApp bot'
    },
    'atassa': {
      name: 'ATASSA-MD', repoUrl: 'https://github.com/mauricegift/atassa', branch: 'main',
      pairingUrl: 'https://session.gifted.co.ke', sessionEnvKey: 'SESSION_ID', description: 'Atassa-MD multi-device WhatsApp bot'
    },
    'pretty-md': {
      name: 'PRETTY-MD', repoUrl: 'https://github.com/xhyphertech/Pretty-md', branch: 'main',
      pairingUrl: 'https://pair.xhyphertech.com/', sessionEnvKey: 'SESSION_ID',
      profileUrl: 'https://github.com/xhyphertech',
      description: 'Advanced WhatsApp assistant by XHYPHER TECH · Node.js · ImageMagick/FFmpeg/WebP'
    },
    'cyntron-x': {
      name: 'CYNTRON-X', repoUrl: 'https://github.com/mgazah/Cyntron-X', branch: 'main',
      pairingUrl: '', sessionEnvKey: 'SESSION_ID',
      profileUrl: 'https://github.com/mgazah',
      description: 'Multi-device WhatsApp bot by UNSTOPPABLE · 237 commands · Baileys 7'
    },
    'prince-mdx': {
      name: 'PRINCE-MDX', repoUrl: 'https://github.com/HayMosh1116/HAYMOSH_BOTV2', branch: 'main',
      pairingUrl: 'https://haymoshmdx-production-2ed6.up.railway.app/pairing', sessionEnvKey: 'SESSION_ID',
      profileUrl: 'https://github.com/HayMosh1116',
      description: 'Advanced multi-device WhatsApp bot by HAYMOSH · optional session / protected pairing page'
    },
    'keith-md': {
      name: 'KEITH-MD', repoUrl: 'https://github.com/kkeizza/Keith', branch: 'main',
      pairingUrl: 'https://keithsite.lol/keithpair', sessionEnvKey: 'SESSION',
      profileUrl: 'https://github.com/kkeizza',
      description: 'WhatsApp multi-device bot by Keith · auto status, media tools and chatbot'
    },
    'ultra-guru': {
      name: 'ULTRA GURU MD', repoUrl: 'https://github.com/GuruhTech/ULTRA-GURU', branch: 'main',
      pairingUrl: 'https://ultra-guru-pair-1.onrender.com/pair', sessionEnvKey: 'SESSION_ID',
      profileUrl: 'https://github.com/GuruhTech',
      description: 'Multi-device WhatsApp bot by GuruTech · AI, media, group tools and games'
    },
    'fee-xmd': {
      name: 'FEE-XMD', repoUrl: 'https://github.com/Fred1e/FEE-XMD', branch: 'main',
      pairingUrl: 'https://fee-session-site.onrender.com/pair', sessionEnvKey: 'SESSION',
      profileUrl: 'https://github.com/Fred1e', description: 'FEE-XMD multi-device WhatsApp bot by FrediAI'
    },
    'isaac-md': {
      name: 'ISAAC-MD', repoUrl: 'https://github.com/kingplayboi/ISAAC', branch: 'main',
      pairingUrl: 'https://session2-bvny.onrender.com/', sessionEnvKey: 'SESSION_ID',
      profileUrl: 'https://github.com/kingplayboi', description: 'ISAAC multi-device WhatsApp bot by ISAAC TECH'
    }
  },

  DEFAULT_HEROKU_APP_PREFIX:
    process.env.DEFAULT_HEROKU_APP_PREFIX || 'teddyxhost',

  PROTECTED_APP_NAMES:
    (process.env.PROTECTED_APP_NAMES || 'teddyxmdhost1-39f912857ad8')
      .split(',')
      .map(x => x.trim())
      .filter(Boolean)
};
