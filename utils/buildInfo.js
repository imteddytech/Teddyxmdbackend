// Identity of the running code — printed once at boot so a glance at the panel
// log answers "are we on the latest build?" without opening any file.
//
// Three things are reported:
//   * package version           — the release intent
//   * git commit (sha + date)   — what is actually on disk, when .git is present
//   * capability markers        — what this build can DO, checked at runtime
//
// The capability markers matter more than the sha: a bot can carry a version
// string it doesn't deserve (folder copied over an older one, a stale
// node_modules, a half-applied pull). "session-bundle v2 ✓" is computed by
// looking for the function, so it cannot lie.
//
// When .git is absent — a panel where files were uploaded by hand — the build
// falls back to the BUILD constant below, and `TEDDY_BUILD=<id>` overrides that
// constant so an operator uploading files by hand can stamp the commit they
// came from. Either way the log says which source it used, and the capability
// marker is measured, never assumed.

'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');

// Fallback identity for builds without .git. Keep in step with releases.
const BUILD = {
    id: 'c04581d',
    date: '2026-12-04',
};

function readPackage() {
    try {
        return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    } catch (_) {
        return {};
    }
}

/** Resolve the real git dir (handles a worktree where .git is a file). */
function gitDir(root) {
    const dotGit = path.join(root, '.git');
    try {
        const stat = fs.statSync(dotGit);
        if (stat.isDirectory()) return dotGit;
        const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
        return m ? path.resolve(root, m[1].trim()) : null;
    } catch (_) {
        return null;
    }
}

/** HEAD sha + branch, read straight from .git — no child process, no git binary. */
function readHead(dir) {
    try {
        const head = fs.readFileSync(path.join(dir, 'HEAD'), 'utf8').trim();
        if (!head.startsWith('ref:')) return { sha: head.trim(), branch: null };

        const ref = head.slice(4).trim();
        const branch = ref.replace(/^refs\/heads\//, '');

        const loose = path.join(dir, ref);
        if (fs.existsSync(loose)) return { sha: fs.readFileSync(loose, 'utf8').trim(), branch };

        // After `git gc` refs live in packed-refs.
        const packed = path.join(dir, 'packed-refs');
        if (fs.existsSync(packed)) {
            for (const line of fs.readFileSync(packed, 'utf8').split('\n')) {
                const [sha, name] = line.trim().split(' ');
                if (name === ref) return { sha, branch };
            }
        }
        return { sha: null, branch };
    } catch (_) {
        return null;
    }
}

/** Commit timestamp, from the loose object. Null when packed or unreadable. */
function readCommitTime(dir, sha) {
    if (!sha || sha.length < 7) return null;
    try {
        const objectPath = path.join(dir, 'objects', sha.slice(0, 2), sha.slice(2));
        if (!fs.existsSync(objectPath)) return null;
        const text = zlib.inflateSync(fs.readFileSync(objectPath)).toString('utf8');
        const m = /^committer .+? (\d+) [+-]\d{4}$/m.exec(text);
        return m ? new Date(Number(m[1]) * 1000) : null;
    } catch (_) {
        return null;
    }
}

/** The installed WhatsApp library and which junexbaileys build it is. */
function readBaileys() {
    try {
        const pkg = JSON.parse(
            fs.readFileSync(path.join(ROOT, 'node_modules', '@whiskeysockets', 'baileys', 'package.json'), 'utf8'),
        );
        return { name: pkg.name, version: pkg.version, build: pkg.juneBuild || null };
    } catch (_) {
        return null;
    }
}

/**
 * What this build can do, verified by looking for the code rather than trusting
 * a version string. Each entry is [label, ok].
 */
function readCapabilities() {
    const caps = [];
    try {
        const auth = require('./store/teddyAuth');
        const bundle = typeof auth.writeSessionBundle === 'function' && typeof auth.isSessionBundle === 'function';
        caps.push(['session-bundle v2', bundle]);
    } catch (_) {
        caps.push(['session-bundle v2', false]);
    }
    return caps;
}

function describe() {
    const pkg = readPackage();
    const dir = gitDir(ROOT);
    const head = dir ? readHead(dir) : null;
    const sha = head?.sha ? head.sha.slice(0, 7) : (process.env.TEDDY_BUILD || BUILD.id);
    const fromGit = Boolean(head?.sha);
    const when = (dir && head?.sha ? readCommitTime(dir, head.sha) : null);
    const date = when
        ? when.toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
        : `${BUILD.date} no-git`;

    return {
        name: pkg.name || '.wdp',
        version: pkg.version || '0.0.0',
        sha,
        branch: head?.branch || null,
        fromGit,
        date,
        baileys: readBaileys(),
        capabilities: readCapabilities(),
    };
}

/** Compact form for the startup table: "v3.1.0 · c04581d · v2 ✓" */
function short() {
    const d = describe();
    const caps = d.capabilities.map(([label, ok]) => `${label}: ${ok ? '✓' : '✗'}`).join(' · ');
    return `v${d.version} · ${d.sha}${d.branch ? ` ${d.branch}` : ''} · ${caps}`;
}

/**
 * One log line: everything needed to tell a stale panel from a current one.
 *
 * Kept under ~110 characters because index.js log() truncates at 120 and would
 * otherwise eat the capability marker — the one part that cannot be faked by a
 * version string. The library prints its own banner (version + build flavour)
 * immediately after this line, so it is not repeated here.
 */
function line() {
    const d = describe();
    const caps = d.capabilities.map(([label, ok]) => `${label} ${ok ? '✓' : '✗'}`).join(' ');
    const parts = [
        `[ BUILD ] v${d.version}`,
        `${d.sha}${d.branch ? ` ${d.branch}` : ''}`,
        d.date.replace(' UTC', 'Z'),
    ];
    if (d.baileys) parts.push(`lib ${d.baileys.version}`);
    parts.push(caps);
    return parts.join(' · ');
}

module.exports = { describe, short, line, BUILD };
