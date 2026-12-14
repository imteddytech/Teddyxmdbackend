/**
 * Built-in Teddy-X-Host (TXH) detection. No env marker, no app.json entry, no team name.
 *
 * TXH deploys bots on Heroku and passes HEROKU_APP_NAME to them. On startup the bot asks the
 * TXH site whether that app is one of its deployments. Only a yes/no comes back. Anything else
 * (own Heroku, Render, panel) gets "no" or no answer and keeps its normal platform name.
 */
const TXH_HOST_URL = 'https://host.teddytech.store';

let txh = false;

async function init() {
  try {
    const app = (process.env.HEROKU_APP_NAME || '').trim().toLowerCase();
    if (!process.env.DYNO || !app) return;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(`${TXH_HOST_URL}/api/bots/txh-verify/${encodeURIComponent(app)}`, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return;
    const data = await res.json();
    txh = data && data.txh === true;
  } catch (_) { /* stay false: falls back to normal Heroku detection */ }
}

const isTXH = () => txh;

module.exports = { init, isTXH };
