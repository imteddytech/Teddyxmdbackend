'use strict';

const axios = require('axios');

const API_URL = 'https://apis.xcasper.space/api/stalker/dns';
const MAX_OUTPUT_LENGTH = 9000;

function clean(value, maxLength = 180) {
    if (value === null || value === undefined) return '';
    return String(value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function normalizeDomain(input) {
    const raw = String(input || '').trim();
    if (!raw || raw.length > 300) return null;

    let parsed;
    try {
        parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    } catch {
        return null;
    }

    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.port ||
        (parsed.pathname !== '/' && parsed.pathname !== '') || parsed.search || parsed.hash) return null;

    let hostname = parsed.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
    const labels = hostname.split('.');
    if (hostname.length > 253 || labels.length < 2 || labels.some(label =>
        label.length < 1 || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
    )) return null;
    return hostname;
}

function appendRecords(lines, title, records, limit = 10) {
    if (!Array.isArray(records) || !records.length) return;
    lines.push(`\n📌 *${title} (${records.length})*`);
    for (const record of records.slice(0, limit)) {
        const data = clean(record?.data, 220);
        if (!data) continue;
        const ttl = record?.ttl === undefined || record?.ttl === null ? '' : ` (TTL: ${clean(record.ttl, 20)}s)`;
        lines.push(`  • ${data}${ttl}`);
    }
    if (records.length > limit) lines.push(`  … and ${records.length - limit} more`);
}

function formatResult(data) {
    const lines = [`🔍 *DNS LOOKUP: ${clean(data.domain, 200) || 'domain'}*`, ''];
    const summary = data.summary;
    const dns = data.dns;

    if (summary && typeof summary === 'object') {
        lines.push('📋 *SUMMARY*');
        if (Array.isArray(summary.ipAddresses) && summary.ipAddresses.length) {
            lines.push(`🌐 *IPv4:* ${summary.ipAddresses.slice(0, 8).map(v => clean(v, 70)).filter(Boolean).join(', ')}`);
        }
        if (Array.isArray(summary.ipv6Addresses) && summary.ipv6Addresses.length) {
            lines.push(`🌐 *IPv6:* ${clean(summary.ipv6Addresses[0], 70)}`);
            if (summary.ipv6Addresses.length > 1) lines.push(`   +${summary.ipv6Addresses.length - 1} more`);
        }
        for (const [key, label] of [['mailServers', 'Mail Servers'], ['nameServers', 'Name Servers']]) {
            if (Array.isArray(summary[key]) && summary[key].length) {
                lines.push(`${key === 'mailServers' ? '📧' : '🖧'} *${label}:* ${summary[key].slice(0, 8).map(v => clean(v, 100)).filter(Boolean).join(', ')}`);
            }
        }
        if (summary.webServer) lines.push(`🖥️ *Web Server:* ${clean(summary.webServer)}`);
        if (summary.poweredBy) lines.push(`⚡ *Powered By:* ${clean(summary.poweredBy)}`);
        lines.push(`🔒 *SSL:* ${summary.ssl ? 'Yes ✅' : 'No ❌'}`);
        lines.push(`☁️ *Cloudflare:* ${summary.cloudflare ? 'Yes ☁️' : 'No'}`);
        if (summary.statusCode !== undefined) lines.push(`📡 *Status:* ${clean(summary.statusCode, 30)}`);
        lines.push('');
    }

    if (dns && typeof dns === 'object') {
        lines.push(`📚 *DNS RECORDS${dns.totalRecords !== undefined ? ` (${clean(dns.totalRecords, 20)} total)` : ''}*`);
        appendRecords(lines, `A Records`, dns.A);
        appendRecords(lines, `AAAA Records`, dns.AAAA);
        appendRecords(lines, `CNAME Records`, dns.CNAME);
        appendRecords(lines, `MX Records`, dns.MX);
        appendRecords(lines, `NS Records`, dns.NS);
        if (Array.isArray(dns.TXT) && dns.TXT.length) {
            lines.push(`\n📌 *TXT Records (${dns.TXT.length})*`);
            for (const record of dns.TXT.slice(0, 3)) {
                const text = clean(record?.data, 50);
                if (text) lines.push(`  • ${text}${record?.ttl == null ? '' : ` (TTL: ${clean(record.ttl, 20)}s)`}`);
            }
            if (dns.TXT.length > 3) lines.push(`  … and ${dns.TXT.length - 3} more TXT records`);
        }
        lines.push('');
    }

    const email = data.emailSecurity;
    if (email && typeof email === 'object') {
        lines.push('📧 *EMAIL SECURITY*');
        lines.push(`🛡️ *SPF:* ${email.spf ? 'Yes ✅' : 'No ❌'}`);
        lines.push(`🔐 *DMARC:* ${email.dmarc ? 'Yes ✅' : 'No ❌'}`);
        lines.push(`🔑 *DKIM:* ${email.dkim ? 'Yes ✅' : 'No ❌'}`, '');
    }

    const headers = data.security?.headers;
    if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
        const entries = Object.entries(headers).filter(([, value]) => typeof value === 'boolean');
        const present = entries.filter(([, value]) => value).length;
        lines.push('🔒 *SECURITY HEADERS*', `✅ *Present:* ${present}/${entries.length}`);
        const names = {
            'strict-transport-security': 'HSTS',
            'x-frame-options': 'X-Frame',
            'x-content-type-options': 'X-Content-Type',
            'content-security-policy': 'CSP',
            'x-xss-protection': 'X-XSS',
            'referrer-policy': 'Referrer-Policy',
        };
        const missing = entries.filter(([, value]) => !value).map(([key]) => names[key] || clean(key, 60));
        if (missing.length) lines.push(`❌ *Missing:* ${missing.slice(0, 12).join(', ')}`);
        lines.push('');
    }

    const server = data.server;
    if (server && typeof server === 'object') {
        lines.push('🖥️ *SERVER INFO*');
        if (server.statusCode !== undefined || server.statusText) lines.push(`📡 *Status:* ${clean(server.statusCode, 20)} ${clean(server.statusText, 80)}`.trim());
        lines.push(`🔒 *SSL:* ${server.ssl ? 'Yes ✅' : 'No ❌'}`);
        lines.push(`🔄 *Redirected:* ${server.redirected ? 'Yes' : 'No'}`);
        if (server.headers?.server) lines.push(`🖥️ *Server:* ${clean(server.headers.server)}`);
        if (server.headers?.['x-powered-by']) lines.push(`⚡ *Powered By:* ${clean(server.headers['x-powered-by'])}`);
    }

    lines.push('', '> dnsstalk');
    const result = lines.join('\n');
    return result.length > MAX_OUTPUT_LENGTH
        ? `${result.slice(0, MAX_OUTPUT_LENGTH - 24)}\n… (output shortened)`
        : result;
}

module.exports = {
    name: 'dnsstalk',
    aliases: ['dnslookup', 'dnsinfo'],
    category: 'stalker',
    description: 'Get DNS records and domain information',
    usage: '.dnsstalk <domain>',

    async execute(sock, msg, args, extra) {
        const reply = typeof extra?.reply === 'function'
            ? extra.reply
            : text => sock.sendMessage(extra?.from || msg.key?.remoteJid, { text }, { quoted: msg });
        const input = Array.isArray(args) ? args[0] : '';
        if (!input) {
            return reply(`🔍 *DNS STALKER*\n\nUsage: ${extra?.prefix || '.'}dnsstalk <domain>\nExample: ${extra?.prefix || '.'}dnsstalk example.com`);
        }

        const domain = normalizeDomain(input);
        if (!domain) return reply('❌ Enter a valid domain name only (for example: example.com); URLs with paths, ports, or credentials are not accepted.');

        try {
            const response = await axios.get(API_URL, {
                params: { domain },
                timeout: 15000,
                maxContentLength: 1024 * 1024,
                maxBodyLength: 1024 * 1024,
                headers: { Accept: 'application/json' },
            });
            if (!response.data?.success) {
                return reply(`❌ Could not retrieve DNS information for ${domain}. Check the domain and try again.`);
            }
            return reply(formatResult(response.data));
        } catch (error) {
            console.error('[dnsstalk] lookup failed:', error.message || error);
            if (error.response?.status === 404) {
                return reply(`❌ Domain "${domain}" was not found or is unreachable.`);
            }
            return reply('❌ DNS lookup failed; the lookup service may be unavailable. Please try again later.');
        }
    },
};
