const axios = require('axios');

const API_BASE = 'https://keithhostdeploysite-22l75uk5-ff0ccc337078.herokuapp.com';
const REQUEST_TIMEOUT_MS = 25000;
const OUTPUT_LIMIT = 12000;
const LIST_LIMIT = 25;
const HEADERS = {
  Accept: 'application/json, text/plain, */*',
  'User-Agent': 'Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36',
};

async function request(path, params = {}) {
  try {
    const { data } = await axios.get(`${API_BASE}${path}`, {
      params,
      timeout: REQUEST_TIMEOUT_MS,
      headers: HEADERS,
    });

    if (data?.status === false || data?.success === false) {
      throw new Error(data.error || data.message || 'Sports API reported an unsuccessful request');
    }
    return data?.result ?? data;
  } catch (error) {
    const body = error?.response?.data;
    const detail = body?.error || body?.message || error.message || 'Request failed';
    const status = error?.response?.status;
    throw new Error(status ? `HTTP ${status}: ${detail}` : detail);
  }
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') return Object.values(value);
  return [];
}

const LIST_KEYS = [
  'games', 'upcomingMatches', 'matches', 'standings', 'scorers', 'items',
  'list', 'results', 'players', 'teams', 'venues', 'events',
];

function findList(value, depth = 0) {
  if (depth > 4 || !value || typeof value !== 'object') return null;
  if (Array.isArray(value)) return value;

  for (const key of LIST_KEYS) {
    const candidate = value[key];
    if (Array.isArray(candidate)) return candidate;
    if (key === 'games' && candidate && typeof candidate === 'object') {
      return Object.values(candidate);
    }
  }
  for (const key of ['data', 'result', 'response']) {
    const nested = findList(value[key], depth + 1);
    if (nested) return nested;
  }
  return null;
}

function displayDate(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value === 'number' || /^\d{10,13}$/.test(String(value))) {
    let timestamp = Number(value);
    if (timestamp < 100000000000) timestamp *= 1000;
    const date = new Date(timestamp);
    if (!Number.isNaN(date.getTime())) return date.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  }
  return String(value);
}

function formatMatch(row, index) {
  const home = row.homeTeam || row.team1?.name || row.p1 || row.home || row.home_name;
  const away = row.awayTeam || row.team2?.name || row.p2 || row.away || row.away_name;
  if (!home && !away) return null;

  const score1 = row.team1?.score ?? row.R?.r1 ?? row.homeScore ?? row.score1;
  const score2 = row.team2?.score ?? row.R?.r2 ?? row.awayScore ?? row.score2;
  const score = score1 !== undefined || score2 !== undefined ? ` *${score1 ?? '-'}–${score2 ?? '-'}*` : '';
  const status = row.status || row.R?.st || row.timeDesc || row.cm;
  const date = displayDate(row.date || row.startTime || row.dt);
  const time = row.tm ? String(row.tm) : '';
  const competition = row.competition || row.league || row.tournament;

  const lines = [`${index + 1}. *${home || '?'}* vs *${away || '?'}*${score}`];
  if (competition) lines.push(`   🏆 ${competition}`);
  if (date || time) lines.push(`   📅 ${[date, time].filter(Boolean).join(' ')}`);
  if (status) lines.push(`   🔄 ${status}`);
  return lines.join('\n');
}

function formatRecord(row, index) {
  const match = formatMatch(row, index);
  if (match) return match;
  if (row && typeof row === 'object') {
    const label = row.name || row.player || row.team || row.teamName || row.title || row.competition;
    const stats = Object.entries(row)
      .filter(([key, value]) => value !== undefined && value !== null && typeof value !== 'object')
      .slice(0, 8)
      .map(([key, value]) => `${key}: ${value}`)
      .join(' | ');
    return `${index + 1}. ${label ? `*${label}* — ` : ''}${stats || JSON.stringify(row)}`;
  }
  return `${index + 1}. ${String(row)}`;
}

function formatResponse(data) {
  const list = findList(data);
  if (list?.length) {
    const shown = list.slice(0, LIST_LIMIT).map(formatRecord).join('\n\n');
    const remainder = list.length > LIST_LIMIT ? `\n\n…and ${list.length - LIST_LIMIT} more.` : '';
    return `${shown}${remainder}`;
  }
  if (data === undefined || data === null) return '_No data returned._';
  if (typeof data === 'string') return data.slice(0, OUTPUT_LIMIT);
  const json = JSON.stringify(data, null, 2);
  return json.length > OUTPUT_LIMIT ? `${json.slice(0, OUTPUT_LIMIT - 30)}\n… (response shortened)` : json;
}

async function react(sock, msg, emoji) {
  try {
    await sock.sendMessage(msg.key.remoteJid, { react: { text: emoji, key: msg.key } });
  } catch (_) {}
}

async function sendResult(sock, msg, extra, title, path, params = {}) {
  await react(sock, msg, '⏳');
  try {
    const data = await request(path, params);
    const text = `┏━━『 ${title} 』━━\n\n${formatResponse(data)}`;
    const chunks = [];
    for (let offset = 0; offset < text.length; offset += 3500) {
      chunks.push(text.slice(offset, offset + 3500));
    }
    for (let index = 0; index < chunks.length; index++) {
      await sock.sendMessage(
        msg.key.remoteJid,
        { text: chunks[index] },
        { quoted: index === 0 ? msg : undefined }
      );
      if (index < chunks.length - 1) await new Promise(resolve => setTimeout(resolve, 350));
    }
    await react(sock, msg, '✅');
  } catch (error) {
    await react(sock, msg, '❌');
    await extra.reply(`❌ ${title} failed: ${error.message}`);
  }
}

function queryCommand(name, path, title, aliases = []) {
  return {
    name,
    aliases,
    category: 'sports',
    description: title,
    usage: `.${name} <search text>`,
    async execute(sock, msg, args, extra) {
      const query = args.join(' ').trim();
      if (!query) return extra.reply(`Usage: .${name} <search text>`);
      return sendResult(sock, msg, extra, title, path, { q: query });
    },
  };
}

function endpointCommand(name, path, title) {
  return {
    name,
    aliases: [],
    category: 'sports',
    description: title,
    usage: `.${name}`,
    async execute(sock, msg, args, extra) {
      return sendResult(sock, msg, extra, title, path);
    },
  };
}

const LEAGUES = [
  { code: 'epl', name: 'Premier League', aliases: ['premierleague', 'pl'] },
  { code: 'bundesliga', name: 'Bundesliga', aliases: ['buli'] },
  { code: 'euros', name: 'Euros', aliases: ['euro'] },
  { code: 'fifa', name: 'FIFA' },
  { code: 'laliga', name: 'La Liga', aliases: ['laliga'] },
  { code: 'ligue1', name: 'Ligue 1' },
  { code: 'seriea', name: 'Serie A' },
  { code: 'ucl', name: 'UEFA Champions League', aliases: ['championsleague'] },
];
const LEAGUE_OPERATIONS = new Set(['upcomingmatches', 'upcoming', 'matches', 'standings', 'scorers']);

function leagueUsage(league) {
  return [
    `.${league.code} upcoming`,
    `.${league.code} matches`,
    `.${league.code} standings`,
    `.${league.code} scorers`,
  ];
}

function sportsHelp() {
  const leagueLines = LEAGUES.flatMap(league => leagueUsage(league));
  return [
    '┏━━『 SPORTS COMMANDS 』━━',
    '',
    'LIVE SCORES',
    '• .sports live — live football scores',
    '• .livescore2 — live scores and highlights',
    '',
    'SEARCH',
    '• .playersearch <name>',
    '• .teamsearch <name>',
    '• .venuesearch <name>',
    '• .gameevents <match/player/team>',
    '',
    'LEAGUES',
    ...leagueLines.map(command => `• ${command}`),
    '',
    'OTHER',
    '• .fifastandings',
    '• .bet',
    '• .footballnews',
  ].join('\n');
}

function leagueCommand(league) {
  return {
    name: league.code,
    aliases: league.aliases || [],
    category: 'sports',
    description: `${league.name} fixtures, results, standings, and scorers`,
    usage: leagueUsage(league).join(' | '),
    async execute(sock, msg, args, extra) {
      const requested = (args[0] || '').toLowerCase();
      if (!requested) {
        return extra.reply([
          `┏━━『 ${league.name.toUpperCase()} COMMANDS 』━━`,
          '',
          ...leagueUsage(league).map(command => `• ${command}`),
        ].join('\n'));
      }
      const operation = requested === 'upcoming' ? 'upcomingmatches' : requested;
      if (!LEAGUE_OPERATIONS.has(operation)) {
        return extra.reply(`Usage:\n${leagueUsage(league).map(command => `• ${command}`).join('\n')}`);
      }
      const title = `${league.name} ${operation === 'upcomingmatches' ? 'upcoming matches' : operation}`;
      return sendResult(sock, msg, extra, title, `/${league.code}/${operation}`);
    },
  };
}

const LEAGUE_ENDPOINT_COMMANDS = LEAGUES.flatMap(league => {
  const code = league.code;
  const label = league.name;
  const standingsCommand = code === 'fifa' ? 'fifaleaguestandings' : `${code}standings`;
  return [
    endpointCommand(`${code}upcomingmatches`, `/${code}/upcomingmatches`, `${label} UPCOMING MATCHES`),
    endpointCommand(`${code}matches`, `/${code}/matches`, `${label} MATCHES`),
    endpointCommand(standingsCommand, `/${code}/standings`, `${label} STANDINGS`),
    endpointCommand(`${code}scorers`, `/${code}/scorers`, `${label} TOP SCORERS`),
  ];
});

const commands = [
  {
    name: 'sports',
    aliases: ['sportz', 'livegames', 'livescore'],
    category: 'sports',
    description: 'Show sports command usage and available football commands',
    usage: '.sports [live]',
    async execute(sock, msg, args, extra) {
      const action = (args[0] || '').toLowerCase();
      if (['live', 'scores', 'livescore'].includes(action)) {
        return sendResult(sock, msg, extra, 'LIVE FOOTBALL SCORES', '/livescore');
      }
      return extra.reply(sportsHelp());
    },
  },
  {
    name: 'livescore2',
    aliases: ['livehighlights'],
    category: 'sports',
    description: 'Show live scores with available highlight and stream details',
    usage: '.livescore2',
    async execute(sock, msg, args, extra) {
      return sendResult(sock, msg, extra, 'LIVE SCORES + HIGHLIGHTS', '/livescore2');
    },
  },
  queryCommand('playersearch', '/sport/playersearch', 'SPORT PLAYER SEARCH', ['sportplayer']),
  queryCommand('teamsearch', '/sport/teamsearch', 'SPORT TEAM SEARCH', ['sportteam']),
  queryCommand('venuesearch', '/sport/venuesearch', 'SPORT VENUE SEARCH', ['sportvenue']),
  queryCommand('gameevents', '/sport/gameevents', 'GAME EVENTS HISTORY', ['sportevents']),
  {
    name: 'fifastandings',
    aliases: [],
    category: 'sports',
    description: 'Show FIFA standings and competition information',
    usage: '.fifastandings',
    async execute(sock, msg, args, extra) {
      return sendResult(sock, msg, extra, 'FIFA STANDINGS', '/fifastandings');
    },
  },
  {
    name: 'bet',
    aliases: ['surebet', 'bettingtips'],
    category: 'sports',
    description: 'Show available sure-bet odds tips',
    usage: '.bet',
    async execute(sock, msg, args, extra) {
      return sendResult(sock, msg, extra, 'SURE BET TIPS / ODDS', '/bet');
    },
  },
  {
    name: 'footballnews',
    aliases: ['sportnews'],
    category: 'sports',
    description: 'Show the latest football news',
    usage: '.footballnews',
    async execute(sock, msg, args, extra) {
      return sendResult(sock, msg, extra, 'FOOTBALL NEWS', '/football/news');
    },
  },
  ...LEAGUES.map(leagueCommand),
  ...LEAGUE_ENDPOINT_COMMANDS,
];

module.exports = commands;
