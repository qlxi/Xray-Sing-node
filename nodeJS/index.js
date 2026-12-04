#!/usr/bin/env node
'use strict';

const express = require('express');
const axios = require('axios');
const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

// ============================== HELPERS =====================================
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v) => UUID_RE.test(String(v || '').trim());
const newUuid = () => crypto.randomUUID();

function timestamp(d = new Date()) {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
           `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function envStr(...names) {
    for (const n of names) {
        const v = process.env[n];
        if (v !== undefined && String(v).trim() !== '') return String(v).trim();
    }
    return '';
}
function envInt(def, names, min = 1, max = 65535) {
    for (const n of names) {
        const v = parseInt(process.env[n], 10);
        if (Number.isFinite(v) && v >= min && v <= max) return v;
    }
    return def;
}
function envBool(names, def = false) {
    const v = envStr(...names).toLowerCase();
    if (!v) return def;
    return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}
function sanitizePathSegment(raw) {
    const s = String(raw || '').trim().replace(/^\/+|\/+$/g, '');
    return /^[A-Za-z0-9._~-]+$/.test(s) ? s : '';
}
function hostForUrl(host) {
    return String(host).includes(':') ? `[${host}]` : String(host);
}
function dirWritable(p) {
    try {
        fs.mkdirSync(p, { recursive: true });
        const t = path.join(p, `.w${process.pid}`);
        fs.writeFileSync(t, 'ok');
        fs.unlinkSync(t);
        return true;
    } catch { return false; }
}
function resolveDataDir() {
    const explicit = envStr('FILE_PATH');
    if (explicit) return explicit;
    const mode = (envStr('STORAGE') || 'tmp').toLowerCase();
    const home = os.homedir() || '/root';
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    const shm = ['/dev/shm', uid !== null ? `/run/user/${uid}` : null]
        .filter(Boolean).map((b) => path.join(b, '.node-cache'));
    const tmp = ['/tmp', '/var/tmp', os.tmpdir()].map((b) => path.join(b, '.node-cache'));
    const fallback = path.join(home, '.cache', 'node-runtime');
    const order = (mode === 'shm' || mode === 'auto')
        ? [...shm, ...tmp, fallback]
        : [...tmp, ...shm, fallback];
    for (const c of order) if (dirWritable(c)) return c;
    return fallback;
}

// ============================ CONFIGURATION =================================
const PUBLIC_PORT = envInt(2705, ['SB_PORT', 'SERVER_PORT', 'PORT']);
let VLESS_LOCAL_PORT = envInt(12080, ['VLESS_LOCAL_PORT']);
if (VLESS_LOCAL_PORT === PUBLIC_PORT) {
    VLESS_LOCAL_PORT = PUBLIC_PORT === 12080 ? 12081 : 12080;
}

const CONFIG = {
    PANEL_NAME: envStr('PANEL_NAME') || 'Xray-Sing',
    PANEL_LANG: (envStr('PANEL_LANG') || '').toLowerCase(),
    CAMOUFLAGE: envBool(['CAMOUFLAGE', 'MASK', 'STEALTH'], true),
    REAL_LOG_WINDOW: envInt(180, ['REAL_LOG_WINDOW', 'REAL_LOG_SECONDS'], 0, 86400),
    WIPE_LOG_FILE: envBool(['WIPE_LOG_FILE'], false),
    BOT_USERNAME: envStr('BOT_USERNAME') || 'node_helper_bot',
    FILE_PATH: resolveDataDir(),
    PORT: PUBLIC_PORT,
    VLESS_LOCAL_PORT,
    SB_VERSION: envStr('SB_VERSION') || '1.11.15',
    SB_NAME: envStr('SB_NAME') || 'HY2',
    VLESS_NAME: envStr('VLESS_NAME') || 'VLESS-WS',
    SB_SNI: envStr('SB_SNI') || 'time.android.com',
    SB_MASQUERADE: envStr('SB_MASQUERADE', 'SB_MASS_PROXY') || 'https://www.gstatic.com',
    SB_DOMAIN: envStr('SB_DOMAIN', 'DOMAIN'),
    SB_HOST: envStr('SB_HOST') || '127.0.0.1',
    HY2_UP_MBPS: envInt(100, ['HY2_UP_MBPS'], 1, 100000),
    HY2_DOWN_MBPS: envInt(100, ['HY2_DOWN_MBPS'], 1, 100000),
    HY2_IGNORE_CLIENT_BANDWIDTH: envBool(['HY2_IGNORE_CLIENT_BANDWIDTH'], false),
    ENABLE_SYSCTL: envBool(['ENABLE_SYSCTL'], false),
    VLESS_UUID: '',
    HY2_PASSWORD: '',
    OBFS_PASSWORD: '',
    SUB_PATH: '',
    WS_PATH: ''
};

if (CONFIG.CAMOUFLAGE) {
    try { process.title = 'telegram-bot'; } catch { /* ignore */ }
}

const ARCH = ['arm', 'arm64', 'aarch64'].includes(os.arch()) ? 'arm64' : 'amd64';
const DOWNLOAD_URL = envStr('SB_URL') ||
    `https://github.com/SagerNet/sing-box/releases/download/v${CONFIG.SB_VERSION}/` +
    `sing-box-${CONFIG.SB_VERSION}-linux-${ARCH}.tar.gz`;

const RUNTIME_DIR = path.join(CONFIG.FILE_PATH, 'runtime');
const PATHS = {
    RUNTIME_DIR,
    CERT_DIR: path.join(RUNTIME_DIR, 'tls'),
    CERT: path.join(RUNTIME_DIR, 'tls', 'cert.pem'),
    KEY: path.join(RUNTIME_DIR, 'tls', 'key.pem'),
    JSON: path.join(RUNTIME_DIR, 'worker.json'),
    BIN: path.join(RUNTIME_DIR, 'worker'),
    LOG: path.join(RUNTIME_DIR, 'worker.log'),
    DIAG_LOG: path.join(RUNTIME_DIR, '.diag.log'),
    VERSION: path.join(RUNTIME_DIR, '.version'),
    APP_LOG: path.join(CONFIG.FILE_PATH, '.app.log'),
    SECRETS: path.join(CONFIG.FILE_PATH, '.state.json'),
    LINKS: path.join(CONFIG.FILE_PATH, '.session'),
    LEGACY_UUID: path.join(CONFIG.FILE_PATH, 'uuid.txt'),
    LEGACY_OBFS: path.join(CONFIG.FILE_PATH, 'obfs.txt')
};

const state = {
    sbProcess: null,
    httpServer: null,
    shuttingDown: false,
    maskActive: false,
    publicIp: null,
    isp: null,
    hy2Links: [],
    vlessLinks: [],
    hy2Base64: '',
    vlessBase64: '',
    allBase64: ''
};

// ================================ LOGGER ====================================
const COLORS = {
    reset: '\x1b[0m', bright: '\x1b[1m', dim: '\x1b[2m',
    red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m',
    blue: '\x1b[34m', magenta: '\x1b[35m', cyan: '\x1b[36m', white: '\x1b[37m'
};

class Logger {
    static quiet = envBool(['QUIET'], false);
    static buffer = [];
    static fileReady = false;
    static logPath = PATHS.APP_LOG;

    static emit(colored, plain, isError = false) {
        this.toFile(plain);
        if (state.maskActive) return;
        if (this.quiet && !isError) return;
        console.log(colored);
    }
    static fileOnly(plain) { this.toFile(`INFO  ${plain}`); }
    static toFile(plain) {
        const line = `${timestamp()} ${plain}`;
        if (!this.fileReady) {
            if (this.buffer.length < 500) this.buffer.push(line);
            return;
        }
        try { fs.appendFileSync(this.logPath, line + '\n'); } catch { /* ignore */ }
    }
    static enableFile() {
        this.fileReady = true;
        try {
            const pending = this.buffer.splice(0);
            if (pending.length) fs.appendFileSync(this.logPath, pending.join('\n') + '\n');
            fs.chmodSync(this.logPath, 0o600);
        } catch { /* ignore */ }
    }
    static rotateToDecoyFile() {
        try {
            if (fs.existsSync(PATHS.APP_LOG)) {
                try { fs.renameSync(PATHS.APP_LOG, PATHS.DIAG_LOG); } catch { /* ignore */ }
            }
            this.logPath = PATHS.DIAG_LOG;
            fs.writeFileSync(PATHS.APP_LOG, Decoy.fileHeader().join('\n') + '\n', { mode: 0o600 });
            try { fs.chmodSync(PATHS.DIAG_LOG, 0o600); } catch { /* ignore */ }
        } catch { /* ignore */ }
    }

    static info(m)    { this.emit(`${COLORS.cyan}ℹ ${m}${COLORS.reset}`, `INFO  ${m}`); }
    static success(m) { this.emit(`${COLORS.green}✅ ${m}${COLORS.reset}`, `OK    ${m}`); }
    static warning(m) { this.emit(`${COLORS.yellow}⚠ ${m}${COLORS.reset}`, `WARN  ${m}`); }
    static step(m)    { this.emit(`${COLORS.blue}➤ ${m}${COLORS.reset}`, `STEP  ${m}`); }
    static error(m) {
        const t = m instanceof Error ? (m.stack || m.message) : m;
        this.emit(`${COLORS.red}❌ ${t}${COLORS.reset}`, `ERROR ${t}`, true);
    }
    static config(k, v) {
        this.emit(`  ${COLORS.cyan}${k}:${COLORS.reset} ${COLORS.yellow}${v}${COLORS.reset}`, `CONF  ${k}: ${v}`);
    }
    static header(m) {
        this.toFile(`===== ${m} =====`);
        if (state.maskActive || this.quiet) return;
        console.log(`\n${COLORS.bright}${COLORS.magenta}${'='.repeat(56)}${COLORS.reset}`);
        console.log(`${COLORS.bright}${COLORS.magenta}  ${m}${COLORS.reset}`);
        console.log(`${COLORS.bright}${COLORS.magenta}${'='.repeat(56)}${COLORS.reset}\n`);
    }
    static clearConsole() {
        try { if (typeof console.clear === 'function') console.clear(); } catch { /* ignore */ }
        try { process.stdout.write('\x1B[2J\x1B[3J\x1B[H\x1Bc'); } catch { /* ignore */ }
        console.log('\n'.repeat(8));
    }
}

// ============================ DECOY CONSOLE =================================
class Decoy {
    static timers = [];
    static updateId = 480000000 + Math.floor(Math.random() * 9000000);
    static startedAt = Date.now();

    static out(level, msg) {
        const line = `${timestamp()} ${level.padEnd(5)} ${msg}`;
        try { console.log(line); } catch { /* ignore */ }
        if (CONFIG.WIPE_LOG_FILE && state.maskActive) {
            try { fs.appendFileSync(PATHS.APP_LOG, line + '\n'); } catch { /* ignore */ }
        }
    }
    static fileHeader() {
        const t = timestamp();
        return [
            `${t} info  Starting service (env: production)`,
            `${t} info  Node.js ${process.version} | pid ${process.pid}`,
            `${t} info  Loading configuration... done`,
            `${t} info  Storage adapter: memory | cache: enabled`,
            `${t} info  Connecting to Telegram Bot API...`,
            `${t} info  Authorized as @${CONFIG.BOT_USERNAME}`,
            `${t} info  Middlewares: session, throttling, i18n, errorHandler`,
            `${t} info  Commands: /start /help /settings /stats`,
            `${t} info  Long polling started (timeout=30s, limit=100)`,
            `${t} info  Service is ready`
        ];
    }
    static async startup() {
        const steps = [
            ['info', 'Starting service (env: production)'],
            ['info', `Node.js ${process.version} | pid ${process.pid}`],
            ['info', 'Loading configuration... done'],
            ['info', 'Storage adapter: memory | cache: enabled'],
            ['info', 'Connecting to Telegram Bot API...'],
            ['info', `Authorized as @${CONFIG.BOT_USERNAME}`],
            ['info', 'Middlewares: session, throttling, i18n, errorHandler'],
            ['info', 'Commands: /start /help /settings /stats'],
            ['info', 'Long polling started (timeout=30s, limit=100)'],
            ['info', 'Service is ready']
        ];
        for (const [lvl, msg] of steps) {
            if (state.shuttingDown) return;
            this.out(lvl, msg);
            await sleep(180 + Math.floor(Math.random() * 520));
        }
        this.scheduleHeartbeat();
    }
    static async resume() {
        const steps = [
            ['info', `Node.js ${process.version} | pid ${process.pid}`],
            ['info', 'Reconnecting to Telegram Bot API...'],
            ['info', `Authorized as @${CONFIG.BOT_USERNAME}`],
            ['info', 'Long polling started (timeout=30s, limit=100)'],
            ['info', 'Service is ready']
        ];
        for (const [lvl, msg] of steps) {
            if (state.shuttingDown) return;
            this.out(lvl, msg);
            await sleep(200 + Math.floor(Math.random() * 450));
        }
        this.scheduleHeartbeat();
    }
    static scheduleHeartbeat() {
        if (state.shuttingDown) return;
        const delay = 30000 + Math.floor(Math.random() * 60000);
        const t = setTimeout(() => { this.tick(); this.scheduleHeartbeat(); }, delay);
        if (t.unref) t.unref();
        this.timers.push(t);
        if (this.timers.length > 8) this.timers.shift();
    }
    static tick() {
        const rss = Math.round(process.memoryUsage().rss / 1024 / 1024);
        const upMin = Math.floor((Date.now() - this.startedAt) / 60000);
        const roll = Math.random();
        if (roll < 0.45) {
            this.out('debug', `getUpdates ok (0 updates, ${28 + Math.floor(Math.random() * 3)}s)`);
        } else if (roll < 0.75) {
            this.updateId += 1 + Math.floor(Math.random() * 3);
            this.out('info', `update ${this.updateId} → message:text → handler:main (${3 + Math.floor(Math.random() * 25)}ms)`);
        } else if (roll < 0.9) {
            this.out('debug', `session cache: ${1 + Math.floor(Math.random() * 6)} entries, hit-rate ${90 + Math.floor(Math.random() * 9)}%`);
        } else {
            this.out('info', `health: ok | uptime ${upMin}m | rss ${rss}MB`);
        }
    }
    static stop() { this.timers.forEach((t) => clearTimeout(t)); this.timers = []; }
}

// =========================== SYSTEM UTILITIES ===============================
class SystemUtils {
    static ensureDirectory(dirPath, mode = 0o700) {
        if (!fs.existsSync(dirPath)) {
            fs.mkdirSync(dirPath, { recursive: true, mode });
            Logger.info(`Directory created: ${dirPath}`);
        }
    }
    static getAvailableSpaceMb(targetDir) {
        try {
            const checkPath = fs.existsSync(targetDir) ? targetDir : path.dirname(targetDir);
            if (typeof fs.statfsSync === 'function') {
                const st = fs.statfsSync(checkPath);
                const availBytes = Number(st.bavail) * Number(st.bsize);
                if (Number.isFinite(availBytes) && availBytes >= 0) {
                    return Math.floor(availBytes / (1024 * 1024));
                }
            }
        } catch { /* ignore */ }
        try {
            const r = spawnSync('df', ['-Pm', targetDir], { encoding: 'utf8', timeout: 4000 });
            if (r.status === 0 && r.stdout) {
                const lines = r.stdout.trim().split('\n');
                if (lines.length >= 2) {
                    const cols = lines[lines.length - 1].trim().split(/\s+/);
                    const avail = parseInt(cols[3], 10);
                    if (!Number.isNaN(avail)) return avail;
                }
            }
        } catch { /* ignore */ }
        return null;
    }
    static hasEnoughSpace(targetDir, requiredMb = 80) {
        const availMb = this.getAvailableSpaceMb(targetDir);
        return availMb === null ? true : availMb >= requiredMb;
    }
    static async getPublicIp() {
        if (state.publicIp) return state.publicIp;
        const ipRegex = /^(25[0-5]|2[0-4]\d|1\d{2}|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d{2}|[1-9]?\d)){3}$/;
        const candidates = [
            'https://api.ipify.org',
            'https://ipv4.icanhazip.com',
            'https://ifconfig.me/ip',
            'https://ifconfig.co'
        ];
        for (const url of candidates) {
            try {
                const r = await axios.get(url, { timeout: 5000, responseType: 'text' });
                const ip = String(r.data || '').trim();
                if (ipRegex.test(ip)) { state.publicIp = ip; return ip; }
            } catch { /* next */ }
        }
        return null;
    }
    static async getISPInfo() {
        if (state.isp) return state.isp;
        const sanitize = (s) => String(s || '')
            .replace(/[^\w.\-]+/g, '_').replace(/_+/g, '_')
            .replace(/^_|_$/g, '').slice(0, 48) || 'UNKNOWN';
        const sources = [
            { url: 'https://speed.cloudflare.com/meta', pick: (j) => [j.asOrganization || j.asn, j.city || j.colo] },
            { url: 'https://ipinfo.io/json', pick: (j) => [j.org, j.city || j.country] },
            { url: 'http://ip-api.com/json/?fields=status,isp,org,as,city,country',
              pick: (j) => j.status === 'success' ? [j.isp || j.org || j.as, j.city || j.country] : [] }
        ];
        for (const src of sources) {
            try {
                const r = await axios.get(src.url, { timeout: 6000 });
                const label = src.pick(r.data || {}).filter(Boolean).join('-');
                if (label) { state.isp = sanitize(label); return state.isp; }
            } catch { /* next */ }
        }
        state.isp = 'UNKNOWN';
        return state.isp;
    }
    static downloadToFile(url, dest, { timeout = 60000, minBytes = 1024 } = {}) {
        return new Promise((resolve, reject) => {
            const tmp = dest + '.part';
            const writer = fs.createWriteStream(tmp);
            let settled = false;
            const fail = (err) => {
                if (settled) return;
                settled = true;
                try { writer.destroy(); } catch { /* ignore */ }
                fs.unlink(tmp, () => {});
                reject(err instanceof Error ? err : new Error(String(err)));
            };
            axios({ method: 'get', url, responseType: 'stream', timeout, maxContentLength: Infinity, maxBodyLength: Infinity })
                .then((resp) => {
                    resp.data.on('error', fail);
                    writer.on('error', fail);
                    writer.on('finish', () => {
                        if (settled) return;
                        try {
                            const size = fs.statSync(tmp).size;
                            if (size < minBytes) return fail(new Error(`downloaded file too small (${size} bytes)`));
                            fs.renameSync(tmp, dest);
                            settled = true;
                            resolve(dest);
                        } catch (err) { fail(err); }
                    });
                    resp.data.pipe(writer);
                })
                .catch(fail);
        });
    }
    static applySystemOptimizations() {
        Logger.step('Applying system optimizations (sysctl)...');
        const opts = [
            'net.core.rmem_max=268435456', 'net.core.wmem_max=268435456',
            'net.ipv4.tcp_rmem=4096 87380 268435456', 'net.ipv4.tcp_wmem=4096 16384 268435456',
            'net.core.netdev_max_backlog=100000', 'net.core.somaxconn=65535',
            'net.ipv4.tcp_max_syn_backlog=65535', 'net.ipv4.tcp_congestion_control=bbr',
            'net.ipv4.tcp_fastopen=3', 'net.core.default_qdisc=fq_codel',
            'fs.file-max=2097152', 'fs.nr_open=2097152',
            'net.ipv4.tcp_slow_start_after_idle=0', 'net.ipv4.tcp_tw_reuse=1',
            'net.ipv4.tcp_fin_timeout=30', 'net.ipv4.tcp_keepalive_time=1200',
            'net.ipv4.tcp_keepalive_intvl=30', 'net.ipv4.tcp_keepalive_probes=3'
        ];
        let applied = 0;
        for (const kv of opts) {
            try {
                const r = spawnSync('sysctl', ['-w', kv], { stdio: 'ignore', timeout: 4000 });
                if (r.status === 0) applied++;
            } catch { /* ignore */ }
        }
        if (applied > 0) Logger.success(`Applied ${applied} system optimizations`);
        else Logger.warning('Could not apply system optimizations (root privileges required)');
    }
}

// ======================= LAYOUT MIGRATION & SECRETS =========================
function copyIfMissing(src, dst) {
    try {
        if (src && dst && src !== dst && fs.existsSync(src) && !fs.existsSync(dst)) {
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            fs.copyFileSync(src, dst);
        }
    } catch { /* ignore */ }
}
function migrateLayout() {
    const home = os.homedir() || '/root';
    const legacyDirs = [
        path.join(home, '.cache', 'app-runtime'),
        path.join(home, '.cache', 'xray-sing'),
        path.join(home, '.cache', 'node-runtime')
    ];
    for (const old of legacyDirs) {
        try {
            if (!fs.existsSync(old) || old === CONFIG.FILE_PATH) continue;
            copyIfMissing(path.join(old, 'secrets.json'), PATHS.SECRETS);
            copyIfMissing(path.join(old, '.state.json'), PATHS.SECRETS);
            copyIfMissing(path.join(old, 'uuid.txt'), PATHS.LEGACY_UUID);
            copyIfMissing(path.join(old, 'obfs.txt'), PATHS.LEGACY_OBFS);
            copyIfMissing(path.join(old, 'session.txt'), PATHS.LINKS);
            copyIfMissing(path.join(old, 'links.txt'), PATHS.LINKS);
            copyIfMissing(path.join(old, '.session'), PATHS.LINKS);
            const oldRt = path.join(old, 'runtime');
            const oldSb = path.join(old, 'sb');
            const srcRt = fs.existsSync(oldRt) ? oldRt : (fs.existsSync(oldSb) ? oldSb : null);
            if (srcRt && !fs.existsSync(RUNTIME_DIR)) {
                try { fs.renameSync(srcRt, RUNTIME_DIR); }
                catch { try { fs.cpSync(srcRt, RUNTIME_DIR, { recursive: true }); } catch { /* ignore */ } }
            }
        } catch { /* ignore */ }
    }
    try {
        const oldDir = path.join(CONFIG.FILE_PATH, 'sb');
        if (fs.existsSync(oldDir) && !fs.existsSync(RUNTIME_DIR)) fs.renameSync(oldDir, RUNTIME_DIR);
        if (fs.existsSync(RUNTIME_DIR)) {
            const map = [['sb', 'worker'], ['sb.json', 'worker.json'], ['sb.log', 'worker.log'], ['cert', 'tls']];
            for (const [from, to] of map) {
                const a = path.join(RUNTIME_DIR, from);
                const b = path.join(RUNTIME_DIR, to);
                if (fs.existsSync(a) && !fs.existsSync(b)) fs.renameSync(a, b);
            }
        }
    } catch { /* ignore */ }
    for (const old of legacyDirs) {
        try {
            if (old !== CONFIG.FILE_PATH && fs.existsSync(old)) fs.rmSync(old, { recursive: true, force: true });
        } catch { /* ignore */ }
    }
}

function loadSecrets() {
    let saved = {};
    if (fs.existsSync(PATHS.SECRETS)) {
        try { saved = JSON.parse(fs.readFileSync(PATHS.SECRETS, 'utf8')) || {}; }
        catch { Logger.warning('state file corrupted — regenerating'); saved = {}; }
    }
    const readLegacy = (p) => {
        try { return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim() : ''; }
        catch { return ''; }
    };
    const legacyUuid = readLegacy(PATHS.LEGACY_UUID);

    const defaults = {
        vlessUuid:    isUuid(saved.vlessUuid) ? saved.vlessUuid : (isUuid(legacyUuid) ? legacyUuid : newUuid()),
        hy2Password:  isUuid(saved.hy2Password) ? saved.hy2Password : (isUuid(legacyUuid) ? legacyUuid : newUuid()),
        obfsPassword: isUuid(saved.obfsPassword) ? saved.obfsPassword : newUuid(),
        subPath:      sanitizePathSegment(saved.subPath) || newUuid(),
        wsPath:       sanitizePathSegment(saved.wsPath) || (isUuid(legacyUuid) ? legacyUuid : newUuid())
    };

    try {
        if (JSON.stringify(saved) !== JSON.stringify(defaults)) {
            fs.writeFileSync(PATHS.SECRETS, JSON.stringify(defaults, null, 2), { mode: 0o600 });
            try { fs.chmodSync(PATHS.SECRETS, 0o600); } catch { /* ignore */ }
        }
    } catch (err) {
        Logger.warning(`Cannot persist secrets: ${err.message}`);
    }

    const envUuid = envStr('UUID', 'SB_UUID');
    const envHy2  = envStr('HY2_PASSWORD', 'SB_PASSWORD');
    const envObfs = envStr('SB_OBFS_PWD');
    const envSub  = envStr('SUB_PATH');
    const envWs   = envStr('WS_PATH');

    if (envUuid && !isUuid(envUuid)) Logger.warning('UUID env is not a valid UUID — ignoring');
    if (envSub && !sanitizePathSegment(envSub)) Logger.warning('SUB_PATH has unsupported characters — ignoring');
    if (envWs && !sanitizePathSegment(envWs)) Logger.warning('WS_PATH has unsupported characters — ignoring');

    CONFIG.VLESS_UUID    = (envUuid && isUuid(envUuid)) ? envUuid : defaults.vlessUuid;
    CONFIG.HY2_PASSWORD  = envHy2 || defaults.hy2Password;
    CONFIG.OBFS_PASSWORD = envObfs || defaults.obfsPassword;
    CONFIG.SUB_PATH      = sanitizePathSegment(envSub) || defaults.subPath;
    CONFIG.WS_PATH       = sanitizePathSegment(envWs) || defaults.wsPath;
}

// ============================== CORE MANAGER ================================
class SbManager {
    static usingExternalCert = false;
    static restartDelay = 1000;
    static restartTimer = null;
    static stableTimer = null;

    static async getServerHost() {
        if (CONFIG.SB_DOMAIN) return CONFIG.SB_DOMAIN;
        const ip = await SystemUtils.getPublicIp();
        if (ip) return ip;
        Logger.warning(`Public IP detection failed — using fallback host ${CONFIG.SB_HOST}`);
        return CONFIG.SB_HOST;
    }
    static certExpiringSoon() {
        try {
            const r = spawnSync('openssl', ['x509', '-checkend', '2592000', '-noout', '-in', PATHS.CERT], { timeout: 10000 });
            return r.status !== 0;
        } catch { return false; }
    }
    static ensureCertificates() {
        const extCert = envStr('EXTERNAL_CERT');
        const extKey = envStr('EXTERNAL_KEY');
        if (extCert && extKey && fs.existsSync(extCert) && fs.existsSync(extKey)) {
            Logger.info('Using external TLS certificate');
            this.usingExternalCert = true;
            return { cert: extCert, key: extKey };
        }
        this.usingExternalCert = false;
        SystemUtils.ensureDirectory(PATHS.CERT_DIR);
        const needNew = !fs.existsSync(PATHS.CERT) || !fs.existsSync(PATHS.KEY) || this.certExpiringSoon();
        if (needNew) {
            Logger.step('Generating self-signed TLS certificate (10 years)');
            const r = spawnSync('openssl', [
                'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
                '-subj', `/CN=${CONFIG.SB_SNI}`,
                '-addext', `subjectAltName=DNS:${CONFIG.SB_SNI}`,
                '-keyout', PATHS.KEY, '-out', PATHS.CERT, '-days', '3650'
            ], { timeout: 30000 });
            if (r.status !== 0) {
                Logger.error('openssl failed — cannot generate TLS certificate (is openssl installed?)');
                return { cert: null, key: null };
            }
            try { fs.chmodSync(PATHS.KEY, 0o600); } catch { /* ignore */ }
            Logger.success('TLS certificate ready');
        }
        return { cert: PATHS.CERT, key: PATHS.KEY };
    }
    static findExtractedBinary() {
        const direct = path.join(RUNTIME_DIR, `sing-box-${CONFIG.SB_VERSION}-linux-${ARCH}`, 'sing-box');
        if (fs.existsSync(direct)) return direct;
        try {
            for (const e of fs.readdirSync(RUNTIME_DIR)) {
                const p = path.join(RUNTIME_DIR, e, 'sing-box');
                if (e.startsWith('sing-box-') && fs.existsSync(p)) return p;
            }
        } catch { /* ignore */ }
        return null;
    }
    static async ensureBinary() {
        const stamp = `${CONFIG.SB_VERSION}|${DOWNLOAD_URL}`;
        try {
            if (fs.existsSync(PATHS.BIN) && fs.existsSync(PATHS.VERSION) &&
                fs.readFileSync(PATHS.VERSION, 'utf8').trim() === stamp) return true;
        } catch { /* re-download */ }

        if (!SystemUtils.hasEnoughSpace(RUNTIME_DIR, 60)) {
            Logger.error(`Insufficient disk space in ${RUNTIME_DIR}`);
            return false;
        }
        SystemUtils.ensureDirectory(RUNTIME_DIR);
        Logger.step(`Downloading core ${CONFIG.SB_VERSION} (${ARCH})`);
        const tarPath = path.join(RUNTIME_DIR, 'pkg.tar.gz');
        try {
            await SystemUtils.downloadToFile(DOWNLOAD_URL, tarPath, { timeout: 120000, minBytes: 1024 * 1024 });
            const tar = spawnSync('tar', ['-xzf', tarPath, '-C', RUNTIME_DIR], { timeout: 60000 });
            if (tar.status !== 0) throw new Error('tar extraction failed (is tar installed?)');
            const binSrc = this.findExtractedBinary();
            if (!binSrc) throw new Error('binary not found in archive');
            fs.renameSync(binSrc, PATHS.BIN);
            fs.chmodSync(PATHS.BIN, 0o755);
            const ver = spawnSync(PATHS.BIN, ['version'], { encoding: 'utf8', timeout: 10000 });
            if (ver.status !== 0) throw new Error('downloaded binary is not executable on this system');
            fs.writeFileSync(PATHS.VERSION, stamp);
            Logger.success(`Core installed: ${String(ver.stdout || '').split('\n')[0]}`);
            return true;
        } catch (err) {
            Logger.error(`Core install failed: ${err.message}`);
            return false;
        } finally {
            try { fs.unlinkSync(tarPath); } catch { /* ignore */ }
            try {
                for (const e of fs.readdirSync(RUNTIME_DIR)) {
                    if (!e.startsWith('sing-box-')) continue;
                    const p = path.join(RUNTIME_DIR, e);
                    if (fs.statSync(p).isDirectory()) fs.rmSync(p, { recursive: true, force: true });
                }
            } catch { /* ignore */ }
        }
    }
    static writeConfiguration(cert, key) {
        Logger.step('Writing core configuration');
        const config = {
            log: { level: envStr('SB_LOG_LEVEL') || 'warn', timestamp: true },
            inbounds: [
                {
                    type: 'hysteria2',
                    tag: 'hy2-in',
                    listen: '::',
                    listen_port: CONFIG.PORT,
                    users: [{ password: CONFIG.HY2_PASSWORD }],
                    tls: {
                        enabled: true,
                        server_name: CONFIG.SB_SNI,
                        alpn: ['h3'],
                        certificate_path: cert,
                        key_path: key
                    },
                    obfs: { type: 'salamander', password: CONFIG.OBFS_PASSWORD },
                    masquerade: { type: 'proxy', url: CONFIG.SB_MASQUERADE, rewrite_host: true },
                    ignore_client_bandwidth: CONFIG.HY2_IGNORE_CLIENT_BANDWIDTH,
                    up_mbps: CONFIG.HY2_UP_MBPS,
                    down_mbps: CONFIG.HY2_DOWN_MBPS
                },
                {
                    type: 'vless',
                    tag: 'vless-ws-in',
                    listen: '127.0.0.1',
                    listen_port: CONFIG.VLESS_LOCAL_PORT,
                    users: [{ uuid: CONFIG.VLESS_UUID }],
                    tls: { enabled: false },
                    transport: {
                        type: 'ws',
                        path: `/${CONFIG.WS_PATH}`,
                        max_early_data: 2560,
                        early_data_header_name: 'Sec-WebSocket-Protocol'
                    }
                }
            ],
            outbounds: [
                { type: 'direct', tag: 'direct' },
                { type: 'block', tag: 'block' }
            ]
        };
        fs.writeFileSync(PATHS.JSON, JSON.stringify(config, null, 2), { mode: 0o600 });
        Logger.success(`Config ready: UDP :${CONFIG.PORT} + WS 127.0.0.1:${CONFIG.VLESS_LOCAL_PORT}`);
    }
    static start() {
        if (!fs.existsSync(PATHS.BIN)) { Logger.error('Core binary not found'); return null; }
        const check = spawnSync(PATHS.BIN, ['check', '-c', PATHS.JSON], { encoding: 'utf8', timeout: 15000 });
        if (check.status !== 0) {
            Logger.error(`Config invalid: ${String(check.stderr || check.stdout || '').trim()}`);
            return null;
        }
        let logFd = null;
        try { logFd = fs.openSync(PATHS.LOG, 'a'); } catch { /* ignore */ }
        const out = logFd === null ? 'ignore' : logFd;
        const child = spawn(PATHS.BIN, ['run', '-c', PATHS.JSON], { stdio: ['ignore', out, out] });

        let logClosed = false;
        const closeLog = () => {
            if (!logClosed && logFd !== null) { logClosed = true; try { fs.closeSync(logFd); } catch { /* ignore */ } }
        };
        child.on('error', (err) => { Logger.error(`Core spawn error: ${err.message}`); closeLog(); });
        child.on('exit', (code, signal) => {
            closeLog();
            if (state.sbProcess === child) state.sbProcess = null;
            if (state.shuttingDown) return;
            Logger.error(`Core exited (code=${code}, signal=${signal}) — restart in ${Math.round(this.restartDelay / 1000)}s`);
            this.scheduleRestart();
        });

        state.sbProcess = child;
        clearTimeout(this.stableTimer);
        this.stableTimer = setTimeout(() => { this.restartDelay = 1000; }, 60000);
        if (this.stableTimer.unref) this.stableTimer.unref();
        Logger.success(`Core started (pid ${child.pid})`);
        return child;
    }
    static scheduleRestart() {
        if (state.shuttingDown || this.restartTimer) return;
        const delay = this.restartDelay;
        this.restartDelay = Math.min(this.restartDelay * 2, 30000);
        this.restartTimer = setTimeout(() => {
            this.restartTimer = null;
            if (!state.shuttingDown) this.start();
        }, delay);
        if (this.restartTimer.unref) this.restartTimer.unref();
    }
    static async initialize() {
        Logger.header('CORE CONFIGURATION');
        Logger.config('Panel', CONFIG.PANEL_NAME);
        Logger.config('Public port (TCP+UDP)', CONFIG.PORT);
        Logger.config('WS local port', CONFIG.VLESS_LOCAL_PORT);
        Logger.config('VLESS UUID', CONFIG.VLESS_UUID);
        Logger.config('HY2 password', CONFIG.HY2_PASSWORD);
        Logger.config('SNI', CONFIG.SB_SNI);
        Logger.config('WS path', `/${CONFIG.WS_PATH}`);
        Logger.config('SUB path', `/${CONFIG.SUB_PATH}`);
        Logger.config('Domain', CONFIG.SB_DOMAIN || 'not set (auto-detect IP)');
        Logger.config('Version / Arch', `${CONFIG.SB_VERSION} / ${ARCH}`);
        const certs = this.ensureCertificates();
        if (!certs.cert || !certs.key) return false;
        if (!(await this.ensureBinary())) return false;
        this.writeConfiguration(certs.cert, certs.key);
        this.start();
        await sleep(1200);
        return true;
    }
    static async generateLinks() {
        const [isp, host] = await Promise.all([SystemUtils.getISPInfo(), this.getServerHost()]);
        const h = hostForUrl(host);
        const insecure = envStr('LINK_INSECURE') || (this.usingExternalCert ? '0' : '1');
        const hy2Params = new URLSearchParams({
            sni: CONFIG.SB_SNI,
            obfs: 'salamander',
            'obfs-password': CONFIG.OBFS_PASSWORD,
            insecure
        });
        const hy2 = `hysteria2://${encodeURIComponent(CONFIG.HY2_PASSWORD)}@${h}:${CONFIG.PORT}/?` +
                    `${hy2Params.toString()}#${encodeURIComponent(`${CONFIG.SB_NAME}-${isp}`)}`;
        const vlessParams = new URLSearchParams({
            encryption: 'none',
            security: 'none',
            type: 'ws',
            path: `/${CONFIG.WS_PATH}?ed=2560`
        });
        const vless = `vless://${CONFIG.VLESS_UUID}@${h}:${CONFIG.PORT}?` +
                      `${vlessParams.toString()}#${encodeURIComponent(`${CONFIG.VLESS_NAME}-${isp}`)}`;
        state.hy2Links = [hy2];
        state.vlessLinks = [vless];
        state.hy2Base64 = Buffer.from(hy2).toString('base64');
        state.vlessBase64 = Buffer.from(vless).toString('base64');
        state.allBase64 = Buffer.from([hy2, vless].join('\n')).toString('base64');
    }
}

// ============================== HTTP SERVER =================================
class HttpServer {
    static createApp() {
        const app = express();
        app.disable('x-powered-by');
        app.set('trust proxy', true);
        const subRoute = `/${CONFIG.SUB_PATH}`;

        app.use((req, res) => {
            let pathname = req.path || '/';
            try { pathname = decodeURIComponent(pathname); } catch { /* keep raw */ }
            pathname = pathname.replace(/\/+$/, '') || '/';

            if ((req.method === 'GET' || req.method === 'HEAD') && pathname === subRoute) {
                return this.serveSubscription(req, res);
            }
            if (req.method === 'GET' && pathname === '/healthz') {
                res.set('Cache-Control', 'no-store');
                return res.type('application/json').send(JSON.stringify({
                    ok: true,
                    status: 'online',
                    core: (state.sbProcess && state.sbProcess.exitCode === null) ? 'running' : 'stopped',
                    uptime: Math.floor(process.uptime()),
                    protocols: (state.hy2Links.length ? 1 : 0) + (state.vlessLinks.length ? 1 : 0),
                    port: CONFIG.PORT,
                    version: CONFIG.SB_VERSION,
                    ts: Date.now()
                }));
            }
            if (req.method === 'GET' && pathname === '/' && CONFIG.CAMOUFLAGE) {
                return res.type('application/json').send(JSON.stringify({
                    ok: true, service: 'telegram-bot', status: 'running', uptime: Math.floor(process.uptime())
                }));
            }
            return res.status(404).type('text/plain').send('Not Found');
        });
        return app;
    }

    static pickLang(req) {
        const forced = (CONFIG.PANEL_LANG === 'ru' || CONFIG.PANEL_LANG === 'en') ? CONFIG.PANEL_LANG : '';
        if (forced) return forced;
        const q = String((req.query && req.query.lang) || '').toLowerCase();
        if (q === 'ru' || q === 'en') return q;
        const al = String(req.headers['accept-language'] || '').toLowerCase();
        return /(^|[,\s;])ru\b/.test(al) ? 'ru' : 'en';
    }

    static serveSubscription(req, res) {
        res.set('Cache-Control', 'no-store');
        const q = req.query || {};
        const forceRaw = q.raw !== undefined || q.base64 !== undefined;
        const forceHtml = q.html !== undefined;
        const accept = String(req.headers.accept || '');
        const asHtml = forceHtml || (!forceRaw && accept.includes('text/html'));

        if (asHtml) {
            const host = req.get('host') || `${CONFIG.SB_HOST}:${CONFIG.PORT}`;
            const subUrl = `${req.protocol || 'http'}://${host}/${CONFIG.SUB_PATH}`;
            res.set('X-Content-Type-Options', 'nosniff');
            res.set('Referrer-Policy', 'no-referrer');
            return res.send(this.generateHtml(subUrl, this.pickLang(req)));
        }
        res.set('Content-Type', 'text/plain; charset=utf-8');
        res.set('profile-update-interval', '6');
        res.set('subscription-userinfo', 'upload=0; download=0; total=0; expire=0');
        return res.send(state.allBase64 || '');
    }

    static startServer() {
        const app = this.createApp();
        const server = http.createServer(app);
        server.on('clientError', (err, socket) => { try { socket.destroy(); } catch { /* ignore */ } });

        const wsRoute = `/${CONFIG.WS_PATH}`;
        server.on('upgrade', (req, socket, head) => {
            const reject = (code, msg) => {
                try { socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`); } catch { /* ignore */ }
                try { socket.destroy(); } catch { /* ignore */ }
            };
            try {
                if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket') return reject(400, 'Bad Request');
                let p = (req.url || '/').split('?')[0];
                try { p = decodeURIComponent(p); } catch { /* keep raw */ }
                p = p.replace(/\/+$/, '') || '/';
                if (p !== wsRoute) return reject(404, 'Not Found');

                const target = net.connect({ host: '127.0.0.1', port: CONFIG.VLESS_LOCAL_PORT });
                target.setNoDelay(true);
                socket.setNoDelay(true);
                target.setTimeout(10000, () => { try { target.destroy(); } catch { /* ignore */ } });

                target.on('connect', () => {
                    target.setTimeout(0);
                    let reqLines = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
                    for (let i = 0; i < req.rawHeaders.length; i += 2) {
                        reqLines += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
                    }
                    reqLines += '\r\n';
                    target.write(reqLines);
                    if (head && head.length) target.write(head);
                    socket.pipe(target);
                    target.pipe(socket);
                });
                target.on('error', () => { try { socket.destroy(); } catch { /* ignore */ } });
                socket.on('error', () => { try { target.destroy(); } catch { /* ignore */ } });
                socket.on('close', () => { try { target.destroy(); } catch { /* ignore */ } });
                target.on('close', () => { try { socket.destroy(); } catch { /* ignore */ } });
            } catch {
                try { socket.destroy(); } catch { /* ignore */ }
            }
        });

        return new Promise((resolve, reject) => {
            let settled = false;
            server.on('error', (err) => {
                if (!settled) { settled = true; reject(err); }
                else Logger.error(`HTTP server error: ${err.message}`);
            });
            server.listen(CONFIG.PORT, '0.0.0.0', () => {
                settled = true;
                state.httpServer = server;
                Logger.success(`HTTP listener on 0.0.0.0:${CONFIG.PORT}`);
                resolve(server);
            });
        });
    }

    // ---------------------------- panel data -------------------------------
    static escapeHtml(text) {
        const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' };
        return String(text ?? '').replace(/[&<>"']/g, (m) => map[m]);
    }
    static maskSecrets(str, secrets) {
        let out = String(str || '');
        for (const s of secrets) {
            if (!s) continue;
            out = out.split(s).join('••••••••••••');
        }
        return out;
    }
    static panelData(subUrl, lang) {
        const host = String(subUrl).replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
        const secrets = [CONFIG.VLESS_UUID, CONFIG.HY2_PASSWORD, CONFIG.OBFS_PASSWORD];
        const protocols = [];

        if (state.hy2Links.length) {
            const link = state.hy2Links[0];
            protocols.push({
                id: 'hy2', name: 'Hysteria2', tagKey: 'hy2Tagline',
                accent: 'hy2', transport: 'UDP',
                link, masked: this.maskSecrets(link, secrets), base64: state.hy2Base64,
                fields: [
                    { id: 'address', v: host },
                    { id: 'port', v: String(CONFIG.PORT) },
                    { id: 'password', v: CONFIG.HY2_PASSWORD, secret: true },
                    { id: 'sni', v: CONFIG.SB_SNI },
                    { id: 'obfs', v: 'salamander' },
                    { id: 'obfsPassword', v: CONFIG.OBFS_PASSWORD, secret: true },
                    { id: 'alpn', v: 'h3' },
                    { id: 'insecure', v: envStr('LINK_INSECURE') || (SbManager.usingExternalCert ? '0' : '1') },
                    { id: 'bandwidth', v: `${CONFIG.HY2_UP_MBPS} / ${CONFIG.HY2_DOWN_MBPS} Mbps`, unit: true }
                ]
            });
        }
        if (state.vlessLinks.length) {
            const link = state.vlessLinks[0];
            protocols.push({
                id: 'vless', name: 'VLESS-WS', tagKey: 'vlessTagline',
                accent: 'vless', transport: 'TCP',
                link, masked: this.maskSecrets(link, secrets), base64: state.vlessBase64,
                fields: [
                    { id: 'address', v: host },
                    { id: 'port', v: String(CONFIG.PORT) },
                    { id: 'uuid', v: CONFIG.VLESS_UUID, secret: true },
                    { id: 'encryption', v: 'none', trans: true },
                    { id: 'security', v: 'none', trans: true },
                    { id: 'network', v: 'ws' },
                    { id: 'path', v: `/${CONFIG.WS_PATH}` },
                    { id: 'earlyData', v: '2560 (?ed=2560)' }
                ]
            });
        }

        return {
            brand: CONFIG.PANEL_NAME,
            lang: lang === 'ru' ? 'ru' : 'en',
            subUrl, subPath: CONFIG.SUB_PATH, host, port: CONFIG.PORT,
            version: CONFIG.SB_VERSION,
            tlsTrusted: !!SbManager.usingExternalCert,
            core: (state.sbProcess && state.sbProcess.exitCode === null) ? 'running' : 'stopped',
            protocols,
            allBase64: state.allBase64 || '',
            payloadBytes: Buffer.byteLength(state.allBase64 || '', 'utf8')
        };
    }
    static icon(name, cls) {
        return `<svg class="ic${cls ? ' ' + cls : ''}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
    }
    static protocolCard(p) {
        const esc = (s) => this.escapeHtml(s);
        const rows = p.fields.map((f) => {
            let valHtml;
            if (f.trans) {
                valHtml = `<span class="pf-v" data-value="${esc(f.v)}" data-i18n="valNone">${esc(f.v)}</span>`;
            } else if (f.unit) {
                const num = esc(f.v.replace(/\s*Mbps$/, ''));
                valHtml = `<span class="pf-v" data-value="${esc(f.v)}">${num} <span data-i18n="mbps">Mbps</span></span>`;
            } else {
                valHtml = `<span class="pf-v" data-value="${esc(f.v)}"${f.secret ? ' data-secret="1"' : ''}>${esc(f.v)}</span>`;
            }
            return `
        <div class="pf">
          <span class="pf-k" data-i18n="fld_${f.id}">${esc(f.id)}</span>
          ${valHtml}
          <button class="pf-c" type="button" data-copy="${esc(f.v)}" data-i18n-title="copyField" title="Copy" aria-label="Copy">${this.icon('copy')}</button>
        </div>`;
        }).join('');

        return `
<article class="node-card" data-accent="${p.accent}" id="node-${p.id}">
  <div class="nc-glow" aria-hidden="true"></div>
  <header class="nc-head">
    <span class="nc-icon">${this.icon(p.id === 'hy2' ? 'rocket' : 'network')}</span>
    <div class="nc-titles">
      <h3>${esc(p.name)}</h3>
      <p data-i18n="${p.tagKey}">${p.id === 'hy2' ? 'UDP · QUIC · Brutal congestion control' : 'TCP · WebSocket · same public port'}</p>
    </div>
    <span class="nc-live"><i></i><span class="nc-live-t">ready</span></span>
  </header>
  <div class="chips">
    <span class="chip chip-accent">${esc(p.transport)}</span>
    <span class="chip">${p.id === 'hy2' ? 'QUIC / h3' : 'WebSocket'}</span>
    <span class="chip"><span data-i18n="chipPort">port</span> ${esc(String(CONFIG.PORT))}</span>
    <span class="chip" ${p.id === 'hy2' ? 'data-i18n="chipObfs"' : 'data-i18n="chipNoTls"'}>${p.id === 'hy2' ? 'salamander obfs' : 'no TLS'}</span>
  </div>
  <div class="linkwell">
    <div class="lw-top">
      <span class="lw-label" data-i18n="connUri">Connection URI</span>
      <button class="lw-eye" type="button" data-eye="${p.id}" data-i18n-title="toggleSecrets" title="Toggle secrets" aria-label="Toggle secrets">${this.icon('eye')}</button>
    </div>
    <code class="lw-code" data-link="${p.id}">${esc(p.link)}</code>
    <div class="lw-actions">
      <button class="btn btn-solid" type="button" data-copy="${esc(p.link)}">${this.icon('copy')}<span data-i18n="btnCopyLink">Copy link</span></button>
      <button class="btn btn-line" type="button" data-qr="${p.id}">${this.icon('qr')}<span data-i18n="btnQr">QR</span></button>
      <button class="btn btn-line" type="button" data-details="${p.id}">${this.icon('sliders')}<span data-i18n="btnParams">Parameters</span></button>
    </div>
  </div>
  <details class="nc-details">
    <summary>${this.icon('chevron')}<span data-i18n="manualCfg">Manual configuration</span><em class="field-count">${p.fields.length}</em></summary>
    <div class="pf-grid">${rows}</div>
    <div class="b64">
      <span class="lw-label">Base64</span>
      <code>${esc(p.base64)}</code>
      <button class="btn btn-line btn-sm" type="button" data-copy="${esc(p.base64)}">${this.icon('copy')}<span data-i18n="btnCopyB64">Copy Base64</span></button>
    </div>
  </details>
</article>`;
    }

    static generateHtml(subUrl, lang) {
        const esc = (s) => this.escapeHtml(s);
        const data = this.panelData(subUrl, lang);
        const json = JSON.stringify(data)
            .replace(/</g, '\\u003c').replace(/>/g, '\\u003e')
            .replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
        const cards = data.protocols.map((p) => this.protocolCard(p)).join('');
        const n = data.protocols.length;
        const brand = esc(data.brand);
        const ru = data.lang === 'ru';

        return `<!DOCTYPE html>
<html lang="${data.lang}" data-theme="dark">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#070b16">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>${brand}</title>
<style>${this.getStyles()}</style>
</head>
<body>
<svg class="sprite" aria-hidden="true" focusable="false"><defs>
<symbol id="i-shield" viewBox="0 0 24 24"><path d="M12 3l7 3v5.5c0 4.3-2.9 8.2-7 9.5-4.1-1.3-7-5.2-7-9.5V6l7-3z"/></symbol>
<symbol id="i-rocket" viewBox="0 0 24 24"><path d="M13.5 3.5c3.5 0 7 3.5 7 7 0 4-4 8-8.5 10l-2.5-2.5 1.5-3-3-3-3 1.5L2.5 11C4.5 6.5 9.5 3.5 13.5 3.5z"/><circle cx="14.5" cy="9.5" r="1.8"/></symbol>
<symbol id="i-network" viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="5" rx="1.4"/><rect x="2.5" y="16" width="6" height="5" rx="1.4"/><rect x="15.5" y="16" width="6" height="5" rx="1.4"/><path d="M12 8v4M5.5 16v-2.5h13V16"/></symbol>
<symbol id="i-copy" viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2.2"/><path d="M5 15H4.5A1.5 1.5 0 013 13.5v-9A1.5 1.5 0 014.5 3h9A1.5 1.5 0 0115 4.5V5"/></symbol>
<symbol id="i-check" viewBox="0 0 24 24"><path d="M4.5 12.5l5 5 10-11"/></symbol>
<symbol id="i-qr" viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><path d="M14 14h3v3h-3zM20 14v3M14 20h7"/></symbol>
<symbol id="i-download" viewBox="0 0 24 24"><path d="M12 3v12M7 11l5 5 5-5M4 20h16"/></symbol>
<symbol id="i-eye" viewBox="0 0 24 24"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/></symbol>
<symbol id="i-eyeoff" viewBox="0 0 24 24"><path d="M4 4l16 16M9.5 9.7A3 3 0 0014.3 14.5M6.3 6.6C3.9 8.2 2.5 12 2.5 12s3.5 6.5 9.5 6.5c1.7 0 3.2-.5 4.4-1.2M18.6 15.2c1.9-1.6 2.9-3.2 2.9-3.2S18 5.5 12 5.5c-.8 0-1.5.1-2.2.3"/></symbol>
<symbol id="i-chevron" viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></symbol>
<symbol id="i-sun" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4"/></symbol>
<symbol id="i-moon" viewBox="0 0 24 24"><path d="M20 14.5A8.5 8.5 0 019.5 4a8.5 8.5 0 1010.5 10.5z"/></symbol>
<symbol id="i-auto" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 3.5v17a8.5 8.5 0 000-17z" fill="currentColor" stroke="none"/></symbol>
<symbol id="i-activity" viewBox="0 0 24 24"><path d="M2.5 12h4l2.5-7 4 14 2.5-7h6"/></symbol>
<symbol id="i-clock" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 7v5.2l3.2 2"/></symbol>
<symbol id="i-close" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></symbol>
<symbol id="i-sliders" viewBox="0 0 24 24"><path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/></symbol>
<symbol id="i-key" viewBox="0 0 24 24"><circle cx="8" cy="12" r="4"/><path d="M12 12h9M17 12v3M20 12v2.5"/></symbol>
<symbol id="i-server" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/></symbol>
<symbol id="i-zap" viewBox="0 0 24 24"><path d="M13 2L4.5 13.5H11l-1 8.5 8.5-11.5H12l1-8.5z"/></symbol>
<symbol id="i-info" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 7.8h.01"/></symbol>
<symbol id="i-refresh" viewBox="0 0 24 24"><path d="M20 11a8 8 0 10-1.6 5.6M20 5v6h-6"/></symbol>
<symbol id="i-link" viewBox="0 0 24 24"><path d="M10 13.5a4 4 0 006 .5l2.5-2.5a4.2 4.2 0 00-6-6L11 7"/><path d="M14 10.5a4 4 0 00-6-.5L5.5 12.5a4.2 4.2 0 006 6L13 17"/></symbol>
</defs></svg>

<div class="bg-layer" aria-hidden="true">
  <span class="aurora a1"></span><span class="aurora a2"></span><span class="aurora a3"></span>
  <span class="grid-lines"></span><span class="grain"></span>
</div>

<header class="topbar" id="top">
  <div class="tb-inner">
    <a class="brand" href="#top">
      <span class="brand-mark">${this.icon('shield')}</span>
      <span class="brand-txt"><b>${brand}</b><em><span data-i18n="edgeNode">${ru ? 'узел' : 'edge node'}</span> · ${esc(String(data.port))}</em></span>
    </a>
    <nav class="tb-nav">
      <a href="#nodes" data-nav data-i18n="nav_nodes">Nodes</a>
      <a href="#telemetry" data-nav data-i18n="nav_tel">Telemetry</a>
    </nav>
    <div class="tb-right">
      <span class="pill pill-live" id="statusPill"><i></i><span id="statusText">${n ? 'online' : 'starting'}</span></span>
      <span class="pill pill-metric" id="latencyPill">${this.icon('activity')}<span id="latencyText">—</span></span>
      <button class="btn btn-solid btn-sm tb-cta" type="button" data-copy="${esc(subUrl)}">${this.icon('link')}<span data-i18n="btnSub">Subscription</span></button>
    </div>
  </div>
  <div class="tb-progress" id="tbProgress"></div>
</header>

<main class="shell">
  <section class="hero" id="overview">
    <div class="hero-main">
      <div class="eyebrow"><span class="dot"></span> <span data-i18n="eyebrow">subscription endpoint</span></div>
      <h1><span data-i18n="h1a">One port.</span><br><span class="grad" data-i18n="h1b">Two transports.</span></h1>
      <p class="lede" data-i18n-html="lede">Hysteria2 rides UDP/QUIC on port <b>${esc(String(data.port))}</b>; VLESS-WS rides TCP on the very same number.</p>
      <div class="sub-block">
        <div class="sb-head">
          <span class="lw-label" data-i18n="subLabel">Subscription URL</span>
          <span class="sb-hint" data-i18n="subHint">browsers → this page · clients → Base64</span>
        </div>
        <div class="sb-url"><code id="subUrlText">${esc(subUrl)}</code></div>
        <div class="sb-actions">
          <button class="btn btn-solid" type="button" data-copy="${esc(subUrl)}">${this.icon('copy')}<span data-i18n="btnCopyUrl">Copy URL</span></button>
          <button class="btn btn-line" type="button" data-copy="${esc(data.allBase64)}">${this.icon('key')}<span data-i18n="btnCopyB64">Copy Base64</span></button>
          <button class="btn btn-line" type="button" data-qr="sub">${this.icon('qr')}<span data-i18n="btnScan">Scan</span></button>
          <button class="btn btn-line" type="button" id="dlBtn">${this.icon('download')}<span data-i18n="btnExport">Export</span></button>
          <a class="btn btn-ghost" href="${esc(subUrl)}?raw=1" target="_blank" rel="noopener">${this.icon('zap')}<span>Raw</span></a>
        </div>
        <div class="sb-meter"><span id="sbMeterFill"></span></div>
        <div class="sb-foot"><span id="sbCount">${n}</span><span><span id="sbBytes">${data.payloadBytes}</span> <span data-i18n="payload">B payload</span></span></div>
      </div>
    </div>
    <aside class="hero-side">
      <div class="schematic">
        <div class="sch-title">${this.icon('server')}<span data-i18n="topology">port topology</span></div>
        <svg viewBox="0 0 420 210" role="img" aria-label="Topology">
          <defs>
            <linearGradient id="gHy" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#6366f1"/><stop offset="1" stop-color="#22d3ee"/></linearGradient>
            <linearGradient id="gVl" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#6366f1"/><stop offset="1" stop-color="#a78bfa"/></linearGradient>
          </defs>
          <g class="sch-grid"><path d="M0 52h420M0 105h420M0 158h420"/></g>
          <path class="sch-flow base" d="M96 105h60"/>
          <path class="sch-flow hy" d="M262 92C296 92 296 46 330 46"/>
          <path class="sch-flow vl" d="M262 118C296 118 296 164 330 164"/>
          <g class="sch-node"><rect x="10" y="82" width="86" height="46" rx="12"/><text x="53" y="103" data-i18n="schClient">client</text><text x="53" y="118" class="sub" data-i18n="schAnyApp">any app</text></g>
          <g class="sch-node port"><rect x="156" y="74" width="106" height="62" rx="14"/><text x="209" y="99" data-i18n="schPort">PORT</text><text x="209" y="120" class="big">${esc(String(data.port))}</text><circle class="pulse" cx="209" cy="74" r="3"/></g>
          <g class="sch-node hy" data-jump="hy2"><rect x="330" y="22" width="84" height="48" rx="12"/><text x="372" y="43">Hysteria2</text><text x="372" y="58" class="sub">UDP · QUIC</text></g>
          <g class="sch-node vl" data-jump="vless"><rect x="330" y="140" width="84" height="48" rx="12"/><text x="372" y="161">VLESS-WS</text><text x="372" y="176" class="sub">TCP · WS</text></g>
        </svg>
        <div class="sch-legend"><span class="lg hy" data-i18n="udpPath">UDP path</span><span class="lg vl" data-i18n="tcpPath">TCP path</span></div>
      </div>
    </aside>
  </section>

  <section class="controls" aria-label="Controls">
    <div class="ctl"><label data-i18n="ctlTheme">Theme</label>
      <div class="seg" id="themeSeg" role="group">
        <button type="button" data-theme-set="dark" class="is-on">${this.icon('moon')}<span data-i18n="themeDark">Dark</span></button>
        <button type="button" data-theme-set="light">${this.icon('sun')}<span data-i18n="themeLight">Light</span></button>
        <button type="button" data-theme-set="system">${this.icon('auto')}<span data-i18n="themeAuto">Auto</span></button>
      </div>
    </div>
    <div class="ctl"><label data-i18n="ctlSecrets">Secrets</label>
      <button class="switch is-on" type="button" id="secretSw" role="switch" aria-checked="true"><i></i><span>Visible</span></button>
    </div>
    <div class="ctl"><label data-i18n="ctlMotion">Motion</label>
      <button class="switch is-on" type="button" id="motionSw" role="switch" aria-checked="true"><i></i><span>On</span></button>
    </div>
    <div class="ctl"><label data-i18n="ctlProbe">Live probe</label>
      <button class="switch is-on" type="button" id="probeSw" role="switch" aria-checked="true"><i></i><span>Auto</span></button>
    </div>
    <div class="ctl"><label data-i18n="ctlInterval">Interval</label>
      <div class="select-wrap">
        <select id="intervalSel">
          <option value="5000">5 s</option>
          <option value="10000" selected>10 s</option>
          <option value="30000">30 s</option>
        </select>${this.icon('chevron')}
      </div>
    </div>
    <div class="ctl ctl-end"><label>&nbsp;</label>
      <div class="ctl-row">
        <button class="btn btn-line btn-sm" type="button" id="probeNow">${this.icon('refresh')}<span data-i18n="btnProbeNow">Probe now</span></button>
        <button class="btn btn-ghost btn-sm" type="button" id="resetBtn" data-i18n="btnReset">Reset</button>
      </div>
    </div>
  </section>

  <section class="nodes" id="nodes">
    <div class="sec-head">
      <h2>${this.icon('zap')}<span data-i18n="nodesTitle">Nodes</span></h2>
      <span class="sec-note" id="nodesNote"></span>
    </div>
    <div class="node-grid">${cards || `<div class="empty" data-i18n="emptyNodes">Links are still being generated. Refresh in a moment.</div>`}</div>
  </section>

  <section class="telemetry" id="telemetry">
    <div class="sec-head">
      <h2>${this.icon('activity')}<span data-i18n="telTitle">Telemetry</span></h2>
      <span class="sec-note" data-i18n="telNote">HTTP round-trip from your browser to this node — not proxy throughput</span>
    </div>
    <div class="tel-grid">
      <div class="tel-chart">
        <div class="tc-head">
          <div><b id="latNow">—</b><em data-i18n="msCurrent">ms current</em></div>
          <div class="tc-stats">
            <span><span data-i18n="avg">avg</span> <b id="latAvg">—</b></span>
            <span><span data-i18n="min">min</span> <b id="latMin">—</b></span>
            <span><span data-i18n="max">max</span> <b id="latMax">—</b></span>
            <span><span data-i18n="loss">loss</span> <b id="latLoss">0%</b></span>
          </div>
        </div>
        <div class="tc-plot">
          <svg id="sparkSvg" viewBox="0 0 600 160" preserveAspectRatio="none" aria-label="Latency">
            <defs>
              <linearGradient id="sparkFill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stop-color="#22d3ee" stop-opacity=".38"/>
                <stop offset="1" stop-color="#6366f1" stop-opacity="0"/>
              </linearGradient>
              <linearGradient id="sparkLine" x1="0" y1="0" x2="1" y2="0">
                <stop offset="0" stop-color="#6366f1"/><stop offset=".55" stop-color="#22d3ee"/><stop offset="1" stop-color="#34d399"/>
              </linearGradient>
            </defs>
            <g class="spark-grid"><path d="M0 40h600M0 80h600M0 120h600"/></g>
            <path id="sparkArea" d="" fill="url(#sparkFill)"/>
            <path id="sparkPath" d="" fill="none" stroke="url(#sparkLine)" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>
            <circle id="sparkDot" r="4" cx="-10" cy="-10"/>
          </svg>
          <div class="tc-empty" id="sparkEmpty" data-i18n="collecting">collecting samples…</div>
        </div>
      </div>
      <div class="tel-facts">
        <div class="fact"><span class="f-ic">${this.icon('clock')}</span><div><em data-i18n="fUptime">uptime</em><b id="factUptime">—</b></div></div>
        <div class="fact"><span class="f-ic">${this.icon('server')}</span><div><em data-i18n="fCore">core</em><b id="factCore">—</b></div></div>
        <div class="fact"><span class="f-ic">${this.icon('shield')}</span><div><em>sing-box</em><b>${esc(data.version)}</b></div></div>
        <div class="fact"><span class="f-ic">${this.icon('network')}</span><div><em data-i18n="fPort">public port</em><b>${esc(String(data.port))} <small>TCP+UDP</small></b></div></div>
        <div class="fact"><span class="f-ic">${this.icon('key')}</span><div><em>TLS</em><b id="factTls">—</b></div></div>
        <div class="fact"><span class="f-ic">${this.icon('info')}</span><div><em data-i18n="fLast">last probe</em><b id="factLast">—</b></div></div>
      </div>
    </div>
  </section>

  <footer class="foot">
    <span>${brand}</span><i>·</i><span><span data-i18n="chipPort">port</span> ${esc(String(data.port))}</span><i>·</i><span>HY2 UDP + VLESS TCP</span><i>·</i><span>sing-box ${esc(data.version)}</span>
  </footer>
</main>

<div class="scrim" id="scrim" hidden></div>

<div class="modal" id="qrModal" hidden role="dialog" aria-modal="true" aria-labelledby="qrTitle">
  <div class="modal-card">
    <header><h3 id="qrTitle" data-i18n="qrTitle">Scan to import</h3><button class="icon-btn" type="button" data-close aria-label="Close">${this.icon('close')}</button></header>
    <div class="qr-stage"><div id="qrBox"></div></div>
    <p class="qr-sub" id="qrSub"></p>
    <div class="qr-ctl">
      <div class="ctl"><label data-i18n="qrSize">Code size</label>
        <div class="seg" id="qrSizeSeg">
          <button type="button" data-qrsize="220">S</button>
          <button type="button" data-qrsize="300" class="is-on">M</button>
          <button type="button" data-qrsize="400">L</button>
        </div>
      </div>
      <div class="ctl"><label data-i18n="qrTarget">Target</label>
        <div class="select-wrap"><select id="qrTarget"></select>${this.icon('chevron')}</div>
      </div>
    </div>
    <div class="modal-actions">
      <button class="btn btn-solid" type="button" id="qrPng">${this.icon('download')}<span>PNG</span></button>
      <button class="btn btn-line" type="button" id="qrSvg">${this.icon('download')}<span>SVG</span></button>
      <button class="btn btn-line" type="button" id="qrCopy">${this.icon('copy')}<span data-i18n="qrCopyValue">Copy value</span></button>
    </div>
  </div>
</div>

<div class="toast" id="toast" role="status" aria-live="polite">${this.icon('check')}<span id="toastText">Copied</span></div>

<script>window.__PANEL__=${json};</script>
<script>${this.getScript()}</script>
</body>
</html>`;
    }

    static getStyles() {
        return `
*,*::before,*::after{box-sizing:border-box}
[hidden]{display:none!important}
:root{
  --bg:#070b16;--bg2:#0a1020;--surface:#0e1526;--surface2:#131c31;--overlay:#182238;
  --line:rgba(148,163,204,.14);--line2:rgba(148,163,204,.26);
  --text:#e9eefb;--muted:#93a1c0;--faint:#6c7c9e;
  --brand:#6366f1;--brand2:#8b5cf6;--hy2:#22d3ee;--vless:#a78bfa;
  --ok:#34d399;--warn:#fbbf24;--danger:#fb7185;--info:#38bdf8;
  --scrim:rgba(4,7,15,.74);
  --r:18px;--r-sm:11px;--gap:22px;--pad:22px;
  --shadow:0 26px 60px -22px rgba(2,5,14,.9);
  --sans:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Inter,"Helvetica Neue",Arial,sans-serif;
  --mono:ui-monospace,SFMono-Regular,"JetBrains Mono",Menlo,Consolas,"Liberation Mono",monospace;
  --topbar:66px;
}
html[data-theme=light]{
  --bg:#eef1f9;--bg2:#e6ebf7;--surface:#fff;--surface2:#f5f7fd;--overlay:#fff;
  --line:rgba(15,23,42,.10);--line2:rgba(15,23,42,.20);
  --text:#0c1327;--muted:#5a6785;--faint:#8492ad;
  --scrim:rgba(15,23,42,.42);--shadow:0 22px 46px -24px rgba(15,23,42,.42);
}
html{scroll-behavior:smooth;-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font-family:var(--sans);line-height:1.55;
  -webkit-font-smoothing:antialiased;overflow-x:hidden;min-height:100vh}
html[data-motion=off] *{animation:none!important;transition:none!important}
::selection{background:rgba(99,102,241,.34);color:var(--text)}
.sprite{position:absolute;width:0;height:0;overflow:hidden}
.ic{width:17px;height:17px;flex:none;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
a{color:inherit;text-decoration:none}
h1,h2,h3{margin:0;letter-spacing:-.025em;line-height:1.14}
p{margin:0}
code{font-family:var(--mono)}
:focus-visible{outline:2px solid var(--brand2);outline-offset:2px;border-radius:6px}
*{scrollbar-width:thin;scrollbar-color:var(--brand) transparent}
::-webkit-scrollbar{width:11px;height:11px}
::-webkit-scrollbar-track{background:var(--bg2)}
::-webkit-scrollbar-thumb{background:linear-gradient(180deg,var(--brand),var(--brand2));border:3px solid var(--bg2);border-radius:99px}
::-webkit-scrollbar-thumb:hover{background:linear-gradient(180deg,var(--hy2),var(--brand))}

.bg-layer{position:fixed;inset:0;z-index:0;pointer-events:none;overflow:hidden}
.aurora{position:absolute;border-radius:50%;filter:blur(90px);opacity:.5}
.a1{width:56vw;height:56vw;left:-14vw;top:-20vw;background:radial-gradient(circle at 40% 40%,#6366f1,transparent 66%);animation:drift1 26s ease-in-out infinite}
.a2{width:46vw;height:46vw;right:-12vw;top:-8vw;background:radial-gradient(circle at 50% 50%,#22d3ee,transparent 66%);opacity:.34;animation:drift2 32s ease-in-out infinite}
.a3{width:52vw;height:40vw;left:26vw;bottom:-24vw;background:radial-gradient(circle at 50% 50%,#a78bfa,transparent 68%);opacity:.3;animation:drift3 38s ease-in-out infinite}
html[data-theme=light] .aurora{opacity:.24}
@keyframes drift1{0%,100%{transform:translate3d(0,0,0)}50%{transform:translate3d(6vw,4vw,0)}}
@keyframes drift2{0%,100%{transform:translate3d(0,0,0)}50%{transform:translate3d(-5vw,6vw,0)}}
@keyframes drift3{0%,100%{transform:translate3d(0,0,0)}50%{transform:translate3d(4vw,-5vw,0)}}
.grid-lines{position:absolute;inset:0;opacity:.5;
  background-image:linear-gradient(var(--line) 1px,transparent 1px),linear-gradient(90deg,var(--line) 1px,transparent 1px);
  background-size:64px 64px;-webkit-mask-image:radial-gradient(ellipse 80% 60% at 50% 0%,#000,transparent 75%);
  mask-image:radial-gradient(ellipse 80% 60% at 50% 0%,#000,transparent 75%)}
.grain{position:absolute;inset:0;opacity:.045;mix-blend-mode:overlay;
  background-image:url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='140' height='140'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='3'/></filter><rect width='140' height='140' filter='url(%23n)'/></svg>")}

.topbar{position:sticky;top:0;z-index:60;background:var(--bg);
  background:color-mix(in srgb,var(--bg) 82%,transparent);
  backdrop-filter:blur(16px) saturate(150%);-webkit-backdrop-filter:blur(16px) saturate(150%);border-bottom:1px solid var(--line)}
.tb-inner{max-width:1240px;margin:0 auto;height:var(--topbar);padding:0 20px;display:flex;align-items:center;gap:16px}
.brand{display:flex;align-items:center;gap:11px;min-width:0}
.brand-mark{width:36px;height:36px;border-radius:11px;display:grid;place-items:center;color:#fff;flex:none;
  background:linear-gradient(140deg,var(--brand),var(--hy2));box-shadow:0 8px 22px -8px var(--brand)}
.brand-mark .ic{width:19px;height:19px}
.brand-txt{display:flex;flex-direction:column;min-width:0}
.brand-txt b{font-size:1rem;font-weight:700;letter-spacing:-.02em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:34vw}
.brand-txt em{font-style:normal;font-size:.7rem;color:var(--faint);letter-spacing:.04em}
.tb-nav{display:flex;gap:4px;margin-left:6px}
.tb-nav a{font-size:.83rem;color:var(--muted);padding:7px 12px;border-radius:9px;transition:.18s}
.tb-nav a:hover{color:var(--text);background:var(--surface2)}
.tb-nav a.is-active{color:var(--text);background:var(--surface2);box-shadow:inset 0 0 0 1px var(--line2)}
.tb-right{margin-left:auto;display:flex;align-items:center;gap:9px}
.pill{display:inline-flex;align-items:center;gap:7px;height:31px;padding:0 12px;border-radius:99px;font-size:.76rem;font-weight:600;
  border:1px solid var(--line2);background:var(--surface2);color:var(--muted);white-space:nowrap}
.pill-live{color:var(--ok);border-color:rgba(52,211,153,.34);background:rgba(52,211,153,.12)}
.pill-live.is-bad{color:var(--danger);border-color:rgba(251,113,133,.34);background:rgba(251,113,133,.12)}
.pill-live i{width:7px;height:7px;border-radius:50%;background:currentColor;animation:beat 2.4s ease-out infinite}
@keyframes beat{0%{box-shadow:0 0 0 0 rgba(52,211,153,.5)}70%{box-shadow:0 0 0 7px transparent}100%{box-shadow:0 0 0 0 transparent}}
.pill-metric .ic{width:14px;height:14px;color:var(--hy2)}
.tb-progress{height:2px;width:0;background:linear-gradient(90deg,var(--brand),var(--hy2),var(--ok));transition:width .3s linear;opacity:.85}
.icon-btn{width:34px;height:34px;border-radius:10px;display:grid;place-items:center;border:1px solid var(--line2);
  background:var(--surface2);color:var(--muted);cursor:pointer;transition:.18s}
.icon-btn:hover{color:var(--text);border-color:var(--brand);transform:translateY(-1px)}

.shell{position:relative;z-index:1;max-width:1240px;margin:0 auto;padding:34px 20px 60px}
section{scroll-margin-top:calc(var(--topbar) + 18px)}
.sec-head{display:flex;align-items:baseline;gap:14px;flex-wrap:wrap;margin:0 0 16px}
.sec-head h2{display:flex;align-items:center;gap:9px;font-size:1.12rem;font-weight:650}
.sec-head h2 .ic{color:var(--brand2)}
.sec-note{font-size:.78rem;color:var(--faint)}

.hero{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,.85fr);gap:30px;align-items:start;margin-bottom:30px}
.eyebrow{display:inline-flex;align-items:center;gap:8px;font-size:.7rem;letter-spacing:.16em;text-transform:uppercase;color:var(--faint);margin-bottom:14px}
.eyebrow .dot{width:6px;height:6px;border-radius:50%;background:var(--hy2);box-shadow:0 0 12px var(--hy2)}
.hero h1{font-size:clamp(2.1rem,4.6vw,3.35rem);font-weight:700}
.grad{background:linear-gradient(100deg,var(--brand) 0%,var(--vless) 42%,var(--hy2) 100%);-webkit-background-clip:text;background-clip:text;color:transparent}
.lede{color:var(--muted);font-size:.96rem;max-width:48ch;margin-top:14px}
.lede b{color:var(--text);font-weight:650}
.sub-block{margin-top:22px;background:var(--surface);border:1px solid var(--line);border-radius:var(--r);padding:var(--pad);box-shadow:var(--shadow);position:relative;overflow:hidden}
.sub-block::before{content:"";position:absolute;inset:0 0 auto;height:2px;background:linear-gradient(90deg,var(--brand),var(--hy2),var(--vless))}
.sb-head{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:10px}
.lw-label{font-size:.68rem;letter-spacing:.13em;text-transform:uppercase;color:var(--faint);font-weight:650}
.sb-hint{font-size:.72rem;color:var(--faint)}
.sb-url{background:var(--bg2);border:1px solid var(--line);border-radius:var(--r-sm);padding:12px 14px}
.sb-url code{font-size:.8rem;word-break:break-all;color:var(--text);display:block}
.sb-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
.sb-meter{height:4px;border-radius:99px;background:var(--surface2);margin-top:14px;overflow:hidden}
.sb-meter span{display:block;height:100%;width:0;border-radius:99px;background:linear-gradient(90deg,var(--brand),var(--hy2));transition:width .8s cubic-bezier(.2,.8,.2,1)}
.sb-foot{display:flex;justify-content:space-between;font-size:.72rem;color:var(--faint);margin-top:7px}

.btn{display:inline-flex;align-items:center;justify-content:center;gap:7px;height:38px;padding:0 15px;border-radius:var(--r-sm);
  font-family:inherit;font-size:.83rem;font-weight:600;cursor:pointer;border:1px solid transparent;transition:.16s;white-space:nowrap}
.btn:active{transform:scale(.975)}
.btn:disabled{opacity:.45;cursor:not-allowed}
.btn-sm{height:32px;padding:0 11px;font-size:.78rem}
.btn-solid{background:linear-gradient(135deg,var(--brand),var(--brand2));color:#fff;box-shadow:0 10px 24px -12px var(--brand)}
.btn-solid:hover{filter:brightness(1.12)}
.btn-line{background:var(--surface2);color:var(--text);border-color:var(--line2)}
.btn-line:hover{border-color:var(--brand)}
.btn-ghost{background:transparent;color:var(--muted);border-color:var(--line)}
.btn-ghost:hover{color:var(--text);border-color:var(--line2)}
.btn.is-done{background:linear-gradient(135deg,var(--ok),#10b981)!important;color:#04140d!important;border-color:transparent!important}

.hero-side{position:sticky;top:calc(var(--topbar) + 20px)}
.schematic{background:var(--surface);border:1px solid var(--line);border-radius:var(--r);padding:16px 16px 12px;box-shadow:var(--shadow)}
.sch-title{display:flex;align-items:center;gap:8px;font-size:.68rem;letter-spacing:.13em;text-transform:uppercase;color:var(--faint);font-weight:650;margin-bottom:6px}
.sch-title .ic{width:14px;height:14px;color:var(--brand2)}
.schematic svg{width:100%;height:auto;display:block}
.sch-grid path{stroke:var(--line);stroke-width:1;fill:none}
.sch-flow{fill:none;stroke-width:2.4;stroke-linecap:round;stroke-dasharray:7 9;animation:flow 1.1s linear infinite}
.sch-flow.base{stroke:var(--brand);opacity:.85}
.sch-flow.hy{stroke:url(#gHy)}
.sch-flow.vl{stroke:url(#gVl)}
@keyframes flow{to{stroke-dashoffset:-32}}
.sch-node rect{fill:var(--surface2);stroke:var(--line2);stroke-width:1.2}
.sch-node text{fill:var(--text);font-family:var(--sans);font-size:12px;font-weight:600;text-anchor:middle}
.sch-node text.sub{fill:var(--faint);font-size:9.5px;font-weight:500;letter-spacing:.06em}
.sch-node text.big{fill:var(--hy2);font-family:var(--mono);font-size:16px;font-weight:700}
.sch-node.port rect{stroke:var(--brand);fill:rgba(99,102,241,.12)}
.sch-node.hy rect{stroke:rgba(34,211,238,.55)}
.sch-node.vl rect{stroke:rgba(167,139,250,.55)}
.sch-node[data-jump]{cursor:pointer}
.sch-node[data-jump]:hover rect{fill:var(--overlay)}
.pulse{fill:var(--hy2);animation:pulseDot 2s ease-in-out infinite}
@keyframes pulseDot{0%,100%{opacity:.35}50%{opacity:1}}
.sch-legend{display:flex;gap:14px;justify-content:center;margin-top:4px}
.lg{font-size:.7rem;color:var(--faint);display:inline-flex;align-items:center;gap:6px}
.lg::before{content:"";width:16px;height:2.5px;border-radius:2px}
.lg.hy::before{background:var(--hy2)}
.lg.vl::before{background:var(--vless)}

.controls{display:flex;gap:18px;flex-wrap:wrap;align-items:flex-end;background:var(--surface);border:1px solid var(--line);
  border-radius:var(--r);padding:14px 18px;margin-bottom:30px;box-shadow:var(--shadow)}
.ctl{display:flex;flex-direction:column;gap:6px;min-width:0}
.ctl>label{font-size:.66rem;letter-spacing:.12em;text-transform:uppercase;color:var(--faint);font-weight:650}
.ctl-end{margin-left:auto}
.ctl-row{display:flex;gap:8px}
.seg{display:inline-flex;background:var(--bg2);border:1px solid var(--line);border-radius:10px;padding:3px;gap:2px}
.seg button{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 11px;border:0;border-radius:8px;background:transparent;
  color:var(--muted);font-family:inherit;font-size:.77rem;font-weight:600;cursor:pointer;transition:.16s}
.seg button .ic{width:14px;height:14px}
.seg button:hover{color:var(--text)}
.seg button.is-on{background:linear-gradient(135deg,var(--brand),var(--brand2));color:#fff;box-shadow:0 6px 16px -8px var(--brand)}
.switch{display:inline-flex;align-items:center;gap:9px;height:34px;padding:0 13px 0 8px;border-radius:99px;border:1px solid var(--line2);
  background:var(--bg2);color:var(--muted);font-family:inherit;font-size:.78rem;font-weight:600;cursor:pointer;transition:.18s}
.switch i{width:32px;height:18px;border-radius:99px;background:var(--surface2);position:relative;transition:.2s;flex:none;box-shadow:inset 0 0 0 1px var(--line2)}
.switch i::after{content:"";position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:var(--faint);transition:.2s}
.switch.is-on{color:var(--text);border-color:rgba(52,211,153,.4)}
.switch.is-on i{background:rgba(52,211,153,.3)}
.switch.is-on i::after{left:16px;background:var(--ok)}
.select-wrap{position:relative;display:inline-flex;align-items:center}
.select-wrap select{appearance:none;-webkit-appearance:none;height:34px;padding:0 32px 0 12px;border-radius:10px;border:1px solid var(--line2);
  background:var(--bg2);color:var(--text);font-family:inherit;font-size:.78rem;font-weight:600;cursor:pointer}
.select-wrap .ic{position:absolute;right:9px;width:14px;height:14px;color:var(--faint);pointer-events:none}

.node-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(360px,1fr));gap:var(--gap);margin-bottom:34px}
.node-card{position:relative;background:var(--surface);border:1px solid var(--line);border-radius:var(--r);padding:var(--pad);
  box-shadow:var(--shadow);overflow:hidden;transition:transform .22s cubic-bezier(.2,.8,.2,1),border-color .22s,box-shadow .22s}
.node-card[data-accent=hy2]{--acc:var(--hy2);--accSoft:rgba(34,211,238,.14);--accLine:rgba(34,211,238,.32)}
.node-card[data-accent=vless]{--acc:var(--vless);--accSoft:rgba(167,139,250,.14);--accLine:rgba(167,139,250,.32)}
.node-card:hover{transform:translateY(-3px);border-color:var(--accLine)}
.node-card.is-hot{border-color:var(--acc);box-shadow:0 0 0 1px var(--acc),var(--shadow)}
.nc-glow{position:absolute;width:220px;height:220px;right:-70px;top:-90px;border-radius:50%;filter:blur(60px);opacity:.22;
  background:var(--acc);pointer-events:none;transition:opacity .25s}
.node-card:hover .nc-glow{opacity:.4}
.nc-head{display:flex;align-items:flex-start;gap:12px;position:relative}
.nc-icon{width:42px;height:42px;border-radius:12px;display:grid;place-items:center;flex:none;color:var(--acc);
  background:var(--accSoft);box-shadow:inset 0 0 0 1px var(--accLine)}
.nc-icon .ic{width:20px;height:20px}
.nc-titles{min-width:0;flex:1}
.nc-titles h3{font-size:1.1rem;font-weight:650}
.nc-titles p{font-size:.78rem;color:var(--faint);margin-top:2px}
.nc-live{display:inline-flex;align-items:center;gap:6px;font-size:.68rem;font-weight:650;color:var(--ok);text-transform:uppercase;letter-spacing:.08em}
.nc-live i{width:6px;height:6px;border-radius:50%;background:currentColor}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin:14px 0}
.chip{font-size:.7rem;font-weight:600;padding:4px 9px;border-radius:7px;background:var(--surface2);color:var(--muted);border:1px solid var(--line)}
.chip-accent{color:var(--acc);border-color:var(--accLine);background:var(--accSoft)}
.linkwell{background:var(--bg2);border:1px solid var(--line);border-radius:14px;padding:13px}
.lw-top{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px}
.lw-eye{width:26px;height:26px;border-radius:7px;border:1px solid var(--line);background:transparent;color:var(--faint);cursor:pointer;display:grid;place-items:center;transition:.16s}
.lw-eye:hover{color:var(--text);border-color:var(--line2)}
.lw-eye .ic{width:14px;height:14px}
.lw-code{display:block;font-size:.73rem;line-height:1.6;word-break:break-all;color:var(--text);max-height:5.2em;overflow:auto;padding-right:4px;transition:filter .2s}
.lw-code.is-hidden{filter:blur(4px);user-select:none}
.lw-actions{display:flex;gap:7px;flex-wrap:wrap;margin-top:11px}
.nc-details{margin-top:13px;border-top:1px solid var(--line);padding-top:11px}
.nc-details summary{display:flex;align-items:center;gap:8px;cursor:pointer;list-style:none;font-size:.8rem;font-weight:600;color:var(--muted);transition:.16s}
.nc-details summary::-webkit-details-marker{display:none}
.nc-details summary:hover{color:var(--text)}
.nc-details summary em{margin-left:auto;font-style:normal;font-size:.7rem;color:var(--faint)}
.nc-details summary .ic{width:15px;height:15px;transition:transform .2s}
.nc-details[open] summary .ic{transform:rotate(180deg)}
.nc-details[open] summary{color:var(--text);margin-bottom:11px}
.pf-grid{display:grid;gap:1px;background:var(--line);border:1px solid var(--line);border-radius:11px;overflow:hidden}
.pf{display:grid;grid-template-columns:124px minmax(0,1fr) 30px;align-items:center;gap:8px;background:var(--surface2);padding:8px 10px}
.pf-k{font-size:.72rem;color:var(--faint);font-weight:600}
.pf-v{font-family:var(--mono);font-size:.73rem;word-break:break-all;color:var(--text)}
.pf-v.is-hidden{filter:blur(4px);user-select:none}
.pf-c{width:26px;height:26px;border-radius:7px;border:1px solid transparent;background:transparent;color:var(--faint);cursor:pointer;display:grid;place-items:center;transition:.16s}
.pf-c:hover{color:var(--acc);border-color:var(--line2);background:var(--surface)}
.pf-c .ic{width:14px;height:14px}
.b64{margin-top:11px;background:var(--bg2);border:1px solid var(--line);border-radius:11px;padding:11px}
.b64 code{display:block;font-size:.68rem;word-break:break-all;color:var(--muted);margin:7px 0 9px;max-height:4.6em;overflow:auto}
.empty{grid-column:1/-1;text-align:center;padding:44px;color:var(--faint);background:var(--surface);border:1px dashed var(--line2);border-radius:var(--r)}

.telemetry{margin-bottom:10px}
.tel-grid{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(0,1fr);gap:var(--gap)}
.tel-chart{background:var(--surface);border:1px solid var(--line);border-radius:var(--r);padding:var(--pad);box-shadow:var(--shadow)}
.tc-head{display:flex;justify-content:space-between;align-items:flex-end;gap:16px;flex-wrap:wrap;margin-bottom:12px}
.tc-head b{font-size:1.9rem;font-weight:700;font-family:var(--mono);
  background:linear-gradient(120deg,var(--hy2),var(--brand2));-webkit-background-clip:text;background-clip:text;color:transparent}
.tc-head em{font-style:normal;font-size:.72rem;color:var(--faint);display:block}
.tc-stats{display:flex;gap:14px;flex-wrap:wrap;font-size:.74rem;color:var(--faint)}
.tc-stats b{font-size:.82rem;font-family:var(--mono);color:var(--text);background:none;-webkit-text-fill-color:currentColor}
.tc-plot{position:relative;height:160px;background:var(--bg2);border:1px solid var(--line);border-radius:12px;overflow:hidden}
.tc-plot svg{width:100%;height:100%;display:block}
.spark-grid path{stroke:var(--line);stroke-width:1;fill:none}
#sparkDot{fill:var(--ok);stroke:var(--bg2);stroke-width:2}
.tc-empty{position:absolute;inset:0;display:grid;place-items:center;font-size:.78rem;color:var(--faint)}
.tc-empty.is-off{display:none}
.tel-facts{display:grid;grid-template-columns:1fr 1fr;gap:10px;align-content:start}
.fact{display:flex;align-items:center;gap:10px;background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:12px}
.f-ic{width:32px;height:32px;border-radius:9px;display:grid;place-items:center;flex:none;color:var(--brand2);background:var(--surface2)}
.f-ic .ic{width:15px;height:15px}
.fact em{font-style:normal;display:block;font-size:.66rem;letter-spacing:.1em;text-transform:uppercase;color:var(--faint);font-weight:650}
.fact b{font-size:.86rem;font-weight:650;font-family:var(--mono)}
.fact small{font-family:var(--sans);font-size:.66rem;color:var(--faint);font-weight:500}

.foot{display:flex;gap:9px;flex-wrap:wrap;justify-content:center;margin-top:36px;padding-top:20px;border-top:1px solid var(--line);
  font-size:.76rem;color:var(--faint);font-family:var(--mono)}
.foot i{opacity:.45;font-style:normal}

.scrim{position:fixed;inset:0;z-index:80;background:var(--scrim);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);animation:fade .2s ease}
@keyframes fade{from{opacity:0}to{opacity:1}}
.modal{position:fixed;inset:0;z-index:90;display:grid;place-items:center;padding:20px;overflow:auto}
.modal-card{width:min(520px,100%);background:var(--overlay);border:1px solid var(--line2);border-radius:22px;padding:20px;
  box-shadow:0 40px 90px -30px rgba(0,0,0,.8);animation:pop .24s cubic-bezier(.2,.9,.25,1)}
@keyframes pop{from{opacity:0;transform:translateY(14px) scale(.97)}to{opacity:1;transform:none}}
.modal-card header{display:flex;align-items:center;justify-content:space-between;margin-bottom:14px}
.modal-card h3{font-size:1.05rem;font-weight:650}
.qr-stage{display:grid;place-items:center;background:#fff;border-radius:16px;padding:16px;min-height:200px}
#qrBox svg{display:block;max-width:100%;height:auto}
.qr-err{color:#0c1327;font-size:.85rem;text-align:center;padding:20px;font-family:var(--sans)}
.qr-sub{text-align:center;font-size:.78rem;color:var(--faint);margin:11px 0 14px;word-break:break-all}
.qr-ctl{display:flex;gap:16px;flex-wrap:wrap;justify-content:space-between;margin-bottom:14px}
.modal-actions{display:flex;gap:8px;flex-wrap:wrap}
.modal-actions .btn{flex:1;min-width:120px}

.toast{position:fixed;left:50%;bottom:26px;z-index:100;transform:translate(-50%,140%);display:flex;align-items:center;gap:9px;
  padding:11px 18px;border-radius:13px;background:var(--overlay);border:1px solid rgba(52,211,153,.42);
  color:var(--text);font-size:.86rem;font-weight:600;box-shadow:0 22px 50px -18px rgba(0,0,0,.75);opacity:0;
  transition:transform .28s cubic-bezier(.2,.9,.25,1),opacity .28s;pointer-events:none;max-width:90vw}
.toast .ic{color:var(--ok)}
.toast.is-on{transform:translate(-50%,0);opacity:1}
.toast.is-bad{border-color:rgba(251,113,133,.45)}
.toast.is-bad .ic{color:var(--danger)}

@media (max-width:1080px){
  .hero{grid-template-columns:1fr}
  .hero-side{position:static}
  .tel-grid{grid-template-columns:1fr}
}
@media (max-width:900px){
  .tb-nav{display:none}
}
@media (max-width:820px){
  .brand-txt b{max-width:44vw}
  .pill-metric{display:none}
  .tb-cta span{display:none}
  .tb-cta{width:34px;padding:0}
  .node-grid{grid-template-columns:1fr}
  .ctl-end{margin-left:0}
  .controls{gap:14px}
}
@media (max-width:560px){
  .shell{padding:22px 14px 48px}
  .tb-inner{padding:0 12px;gap:8px}
  .hero h1{font-size:2rem}
  .tel-facts{grid-template-columns:1fr}
  .sb-actions .btn,.lw-actions .btn{flex:1}
  .pf{grid-template-columns:100px minmax(0,1fr) 28px}
  .modal-actions .btn{min-width:0}
  .toast{bottom:16px;font-size:.8rem}
  .pill-live span{display:none}
  .pill-live{padding:0 10px}
}
@media (prefers-reduced-motion:reduce){
  *{animation-duration:.001ms!important;animation-iteration-count:1!important;transition-duration:.001ms!important}
  html{scroll-behavior:auto}
}
`;
    }

    static getScript() {
        return `
(function(){
'use strict';
var D = window.__PANEL__ || {protocols:[]};
var root = document.documentElement;
function $(s,c){return (c||document).querySelector(s);}
function $$(s,c){return Array.prototype.slice.call((c||document).querySelectorAll(s));}
function on(sel,ev,fn){var el=$(sel);if(el)el.addEventListener(ev,fn);}
function setText(sel,v){var el=$(sel);if(el)el.textContent=v;}

/* ============================ I18N (automatic) ============================ */
var I18N = {
  en: {
    panelTitle:'edge node', edgeNode:'edge node',
    nav_nodes:'Nodes', nav_tel:'Telemetry', btnSub:'Subscription',
    status_online:'online', status_starting:'starting', status_offline:'unreachable',
    eyebrow:'subscription endpoint', h1a:'One port.', h1b:'Two transports.',
    lede:'Hysteria2 rides UDP/QUIC on port <b>{port}</b>; VLESS-WS rides TCP on the very same number. Import once — your client keeps both and can fail over when a network blocks UDP.',
    subLabel:'Subscription URL', subHint:'browsers → this page · clients → Base64',
    btnCopyUrl:'Copy URL', btnCopyB64:'Copy Base64', btnScan:'Scan', btnExport:'Export',
    payload:'B payload', protoForms:['protocol','protocols'],
    topology:'port topology', schClient:'client', schAnyApp:'any app', schPort:'PORT',
    udpPath:'UDP path', tcpPath:'TCP path',
    ctlTheme:'Theme', ctlSecrets:'Secrets', ctlMotion:'Motion', ctlProbe:'Live probe', ctlInterval:'Interval',
    themeDark:'Dark', themeLight:'Light', themeAuto:'Auto',
    swVisible:'Visible', swHidden:'Hidden', swOn:'On', swOff:'Off', swAuto:'Auto', swPaused:'Paused',
    secN:'{n} seconds', btnProbeNow:'Probe now', btnReset:'Reset',
    nodesTitle:'Nodes', nodesNote:'active: {n} · shared port {port}',
    hy2Tagline:'UDP · QUIC · Brutal congestion control',
    vlessTagline:'TCP · WebSocket · same public port',
    chipPort:'port', chipObfs:'salamander obfs', chipNoTls:'no TLS',
    connUri:'Connection URI', btnCopyLink:'Copy link', btnQr:'QR', btnParams:'Parameters',
    manualCfg:'Manual configuration', fieldForms:['field','fields'],
    stReady:'ready', stDown:'down',
    emptyNodes:'Links are still being generated. Refresh in a moment.',
    telTitle:'Telemetry', telNote:'HTTP round-trip from your browser to this node — not proxy throughput',
    msCurrent:'ms current', avg:'avg', min:'min', max:'max', loss:'loss', collecting:'collecting samples…',
    fUptime:'uptime', fCore:'core', fPort:'public port', fLast:'last probe',
    coreRunning:'running', coreStopped:'stopped',
    tlsTrusted:'trusted', tlsSelf:'self-signed', verifyOn:'verify on', allowInsecure:'allowInsecure',
    never:'never', failed:'failed',
    qrTitle:'Scan to import', qrSize:'Code size', qrTarget:'Target', qrCopyValue:'Copy value',
    qrTooLong:'This value is too long for a QR code.<br>Use <b>Copy value</b> instead.',
    charForms:['char','chars'],
    tgtSub:'Subscription URL', tgtLink:'{name} link', tgtB64:'Base64 payload',
    toastCopied:'Copied to clipboard', toastCopyFail:'Copy failed — select manually',
    toastNothing:'Nothing to copy', toastSaved:'Saved {name}', toastDlFail:'Download unavailable',
    toastSecretsOn:'Secrets visible', toastSecretsOff:'Secrets hidden', toastReset:'Display reset',
    btnCopied:'Copied', copyField:'Copy value', toggleSecrets:'Show / hide secrets',
    valNone:'none', mbps:'Mbps',
    fld_address:'Address', fld_port:'Port', fld_password:'Password', fld_sni:'SNI',
    fld_obfs:'Obfs', fld_obfsPassword:'Obfs password', fld_alpn:'ALPN',
    fld_insecure:'Allow insecure', fld_bandwidth:'Bandwidth', fld_uuid:'UUID',
    fld_encryption:'Encryption', fld_security:'Security', fld_network:'Network',
    fld_path:'Path', fld_earlyData:'Early data',
    upD:'d', upH:'h', upM:'m', upS:'s'
  },
  ru: {
    panelTitle:'панель узла', edgeNode:'узел',
    nav_nodes:'Узлы', nav_tel:'Телеметрия', btnSub:'Подписка',
    status_online:'в сети', status_starting:'запуск', status_offline:'недоступен',
    eyebrow:'адрес подписки', h1a:'Один порт.', h1b:'Два транспорта.',
    lede:'Hysteria2 работает по UDP/QUIC на порту <b>{port}</b>, VLESS-WS — по TCP на том же номере. Импортируйте один раз: клиент получит оба узла и переключится сам, если сеть блокирует UDP.',
    subLabel:'URL подписки', subHint:'браузеры → эта страница · клиенты → Base64',
    btnCopyUrl:'Копировать URL', btnCopyB64:'Копировать Base64', btnScan:'QR-код', btnExport:'Экспорт',
    payload:'Б данных', protoForms:['протокол','протокола','протоколов'],
    topology:'топология порта', schClient:'клиент', schAnyApp:'приложение', schPort:'ПОРТ',
    udpPath:'UDP-путь', tcpPath:'TCP-путь',
    ctlTheme:'Тема', ctlSecrets:'Секреты', ctlMotion:'Анимация', ctlProbe:'Проверка', ctlInterval:'Интервал',
    themeDark:'Тёмная', themeLight:'Светлая', themeAuto:'Авто',
    swVisible:'Видны', swHidden:'Скрыты', swOn:'Вкл', swOff:'Выкл', swAuto:'Авто', swPaused:'Пауза',
    secN:'{n} секунд', btnProbeNow:'Проверить', btnReset:'Сброс',
    nodesTitle:'Узлы', nodesNote:'активно: {n} · общий порт {port}',
    hy2Tagline:'UDP · QUIC · контроль перегрузки Brutal',
    vlessTagline:'TCP · WebSocket · тот же публичный порт',
    chipPort:'порт', chipObfs:'obfs salamander', chipNoTls:'без TLS',
    connUri:'Ссылка подключения', btnCopyLink:'Копировать', btnQr:'QR', btnParams:'Параметры',
    manualCfg:'Ручная настройка', fieldForms:['поле','поля','полей'],
    stReady:'готов', stDown:'недоступен',
    emptyNodes:'Ссылки ещё генерируются. Обновите страницу через минуту.',
    telTitle:'Телеметрия', telNote:'HTTP-задержка от браузера до узла — это не скорость прокси',
    msCurrent:'мс текущая', avg:'среднее', min:'мин', max:'макс', loss:'потери', collecting:'сбор данных…',
    fUptime:'аптайм', fCore:'ядро', fPort:'публичный порт', fLast:'проверка',
    coreRunning:'работает', coreStopped:'остановлено',
    tlsTrusted:'доверенный', tlsSelf:'самоподписанный', verifyOn:'проверка вкл', allowInsecure:'allowInsecure',
    never:'ещё не было', failed:'ошибка',
    qrTitle:'Сканируйте для импорта', qrSize:'Размер', qrTarget:'Что кодируем', qrCopyValue:'Копировать',
    qrTooLong:'Значение слишком длинное для QR-кода.<br>Используйте <b>Копировать</b>.',
    charForms:['символ','символа','символов'],
    tgtSub:'URL подписки', tgtLink:'ссылка {name}', tgtB64:'Base64 целиком',
    toastCopied:'Скопировано в буфер', toastCopyFail:'Не удалось скопировать — выделите вручную',
    toastNothing:'Нечего копировать', toastSaved:'Сохранено: {name}', toastDlFail:'Скачивание недоступно',
    toastSecretsOn:'Секреты показаны', toastSecretsOff:'Секреты скрыты', toastReset:'Настройки сброшены',
    btnCopied:'Готово', copyField:'Копировать значение', toggleSecrets:'Показать / скрыть секреты',
    valNone:'нет', mbps:'Мбит/с',
    fld_address:'Адрес', fld_port:'Порт', fld_password:'Пароль', fld_sni:'SNI',
    fld_obfs:'Obfs', fld_obfsPassword:'Пароль obfs', fld_alpn:'ALPN',
    fld_insecure:'Allow insecure', fld_bandwidth:'Полоса', fld_uuid:'UUID',
    fld_encryption:'Шифрование', fld_security:'Защита', fld_network:'Сеть',
    fld_path:'Путь', fld_earlyData:'Early data',
    upD:'д', upH:'ч', upM:'м', upS:'с'
  }
};

var LANG = (D.lang === 'ru' || D.lang === 'en') ? D.lang
  : (((navigator.language || '').toLowerCase().indexOf('ru') === 0) ? 'ru' : 'en');

var PREF_KEY='xraySing.prefs.v3';
var prefs={theme:'dark',secrets:true,motion:true,probe:true,interval:10000};
try{
  var saved=JSON.parse(localStorage.getItem(PREF_KEY)||'{}');
  for(var k in saved){ if(k in prefs) prefs[k]=saved[k]; }
}catch(e){}
function persist(){try{localStorage.setItem(PREF_KEY,JSON.stringify(prefs));}catch(e){}}

function plural(n,forms){
  if(LANG==='ru'){
    var a=n%10,b=n%100;
    if(a===1&&b!==11)return forms[0];
    if(a>=2&&a<=4&&(b<10||b>=20))return forms[1];
    return forms[2];
  }
  return n===1?forms[0]:forms[1];
}
function t(key,vars){
  var dict=I18N[LANG]||I18N.en;
  var v=dict[key];
  if(v===undefined) v=I18N.en[key];
  if(v===undefined) return key;
  if(typeof v!=='string') return v;
  var merged={port:D.port,n:D.protocols.length};
  if(vars){for(var kk in vars)merged[kk]=vars[kk];}
  return v.replace(/\\{(\\w+)\\}/g,function(m,name){
    return merged[name]!==undefined?String(merged[name]):m;
  });
}

/* ============================ preferences ============================ */
var mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
function applyTheme(){
  var th = prefs.theme==='system' ? (mq && mq.matches ? 'light' : 'dark') : prefs.theme;
  root.setAttribute('data-theme',th);
  var meta=$('meta[name=theme-color]'); if(meta) meta.setAttribute('content', th==='light'?'#eef1f9':'#070b16');
  $$('#themeSeg button').forEach(function(b){b.classList.toggle('is-on', b.getAttribute('data-theme-set')===prefs.theme);});
}
if(mq && mq.addEventListener) mq.addEventListener('change',function(){if(prefs.theme==='system')applyTheme();});
function setSwitch(el,ok,label){
  if(!el)return;
  el.classList.toggle('is-on',!!ok);
  el.setAttribute('aria-checked',String(!!ok));
  var s=el.querySelector('span'); if(s&&label)s.textContent=label;
}
function applyMotion(){
  root.setAttribute('data-motion',prefs.motion?'on':'off');
  setSwitch($('#motionSw'),prefs.motion,t(prefs.motion?'swOn':'swOff'));
}
function findProto(id){for(var i=0;i<D.protocols.length;i++){if(D.protocols[i].id===id)return D.protocols[i];}return null;}
function applySecrets(){
  setSwitch($('#secretSw'),prefs.secrets,t(prefs.secrets?'swVisible':'swHidden'));
  $$('.lw-code').forEach(function(el){
    var p=findProto(el.getAttribute('data-link'));
    if(p) el.textContent = prefs.secrets ? p.link : p.masked;
    el.classList.toggle('is-hidden',!prefs.secrets);
  });
  $$('.pf-v[data-secret]').forEach(function(el){
    el.textContent = prefs.secrets ? el.getAttribute('data-value') : '••••••••••••';
    el.classList.toggle('is-hidden',!prefs.secrets);
  });
  $$('.lw-eye').forEach(function(b){
    b.innerHTML = prefs.secrets ? '<svg class="ic"><use href="#i-eye"/></svg>' : '<svg class="ic"><use href="#i-eyeoff"/></svg>';
  });
}

/* ============================ static text ============================ */
var lastHealth=null, lastProbeOk=null, lastProbeTime=null;
function applyI18n(){
  root.setAttribute('lang',LANG);
  document.title = (D.brand||'Xray-Sing') + ' · ' + t('panelTitle');
  $$('[data-i18n]').forEach(function(el){ el.textContent = t(el.getAttribute('data-i18n')); });
  $$('[data-i18n-html]').forEach(function(el){ el.innerHTML = t(el.getAttribute('data-i18n-html')); });
  $$('[data-i18n-title]').forEach(function(el){
    var v=t(el.getAttribute('data-i18n-title'));
    el.setAttribute('title',v); el.setAttribute('aria-label',v);
  });
  $$('.field-count').forEach(function(em){
    var card=em.closest('.node-card');
    var cnt=card?card.querySelectorAll('.pf').length:0;
    em.textContent=cnt+' '+plural(cnt,t('fieldForms'));
  });
  setText('#nodesNote',t('nodesNote'));
  setText('#sbCount',D.protocols.length+' '+plural(D.protocols.length,t('protoForms')));
  var iv=$('#intervalSel');
  if(iv){
    Array.prototype.forEach.call(iv.options,function(o){
      o.textContent=t('secN',{n:parseInt(o.value,10)/1000});
    });
    iv.value=String(prefs.interval);
  }
  setSwitch($('#motionSw'),prefs.motion,t(prefs.motion?'swOn':'swOff'));
  setSwitch($('#secretSw'),prefs.secrets,t(prefs.secrets?'swVisible':'swHidden'));
  setSwitch($('#probeSw'),prefs.probe,t(prefs.probe?'swAuto':'swPaused'));
  renderStatus();
  renderFacts();
}
function renderStatus(){
  var ok=lastProbeOk;
  var pill=$('#statusPill');
  if(ok===null){ if(pill)pill.classList.remove('is-bad'); setText('#statusText',t('status_starting')); }
  else { if(pill)pill.classList.toggle('is-bad',!ok); setText('#statusText',t(ok?'status_online':'status_offline')); }
  $$('.nc-live').forEach(function(el){
    el.style.color=(ok===false)?'var(--danger)':'';
    var s=el.querySelector('.nc-live-t');
    if(s)s.textContent=t(ok===false?'stDown':'stReady');
  });
  $$('.sch-flow').forEach(function(p){p.style.opacity=(ok===false)?'0.25':'';});
}
function renderFacts(){
  setText('#factCore',t(lastProbeOk===false?'coreStopped':'coreRunning'));
  var f=$('#factTls');
  if(f){
    f.innerHTML=(D.tlsTrusted?t('tlsTrusted'):t('tlsSelf'))+' <small>'+t(D.tlsTrusted?'verifyOn':'allowInsecure')+'</small>';
  }
  if(lastHealth) setText('#factUptime',fmtUptime(lastHealth.uptime));
  setText('#factLast', lastProbeTime ? lastProbeTime : t(lastProbeOk===false?'failed':'never'));
}
function fmtUptime(s){
  s=Math.max(0,s|0);
  var d=Math.floor(s/86400),h=Math.floor(s%86400/3600),m=Math.floor(s%3600/60);
  if(d)return d+t('upD')+' '+h+t('upH');
  if(h)return h+t('upH')+' '+m+t('upM');
  return m+t('upM')+' '+(s%60)+t('upS');
}

/* ============================ feedback ============================ */
var toastEl=$('#toast'), toastTxt=$('#toastText'), toastTimer=null;
function toast(msg,bad){
  if(!toastEl)return;
  if(toastTxt)toastTxt.textContent=msg;
  toastEl.classList.toggle('is-bad',!!bad);
  toastEl.classList.add('is-on');
  clearTimeout(toastTimer);
  toastTimer=setTimeout(function(){toastEl.classList.remove('is-on');},1900);
}
function flash(btn){
  if(!btn||btn.dataset.busy)return;
  btn.dataset.busy='1';
  var html=btn.innerHTML;
  btn.classList.add('is-done');
  btn.innerHTML='<svg class="ic"><use href="#i-check"/></svg><span>'+t('btnCopied')+'</span>';
  setTimeout(function(){btn.classList.remove('is-done');btn.innerHTML=html;delete btn.dataset.busy;},1500);
}
function legacyCopy(text,ok,fail){
  var ta=document.createElement('textarea');
  ta.value=text; ta.setAttribute('readonly','');
  ta.style.cssText='position:fixed;top:0;left:-9999px;opacity:0';
  document.body.appendChild(ta); ta.select();
  try{ta.setSelectionRange(0,text.length);}catch(e){}
  var done=false;
  try{done=document.execCommand('copy');}catch(e){done=false;}
  document.body.removeChild(ta);
  done?ok():fail();
}
function copy(text,btn){
  if(!text){toast(t('toastNothing'),true);return;}
  var ok=function(){toast(t('toastCopied'));flash(btn);};
  var fail=function(){toast(t('toastCopyFail'),true);};
  if(navigator.clipboard && window.isSecureContext){
    navigator.clipboard.writeText(text).then(ok).catch(function(){legacyCopy(text,ok,fail);});
  } else legacyCopy(text,ok,fail);
}
function download(name,content,type){
  try{
    var blob = content instanceof Blob ? content : new Blob([content],{type:type||'text/plain;charset=utf-8'});
    var url=URL.createObjectURL(blob);
    var a=document.createElement('a'); a.href=url; a.download=name;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(function(){URL.revokeObjectURL(url);},1500);
    toast(t('toastSaved',{name:name}));
  }catch(e){toast(t('toastDlFail'),true);}
}

/* ---------------- QR encoder: byte mode, ECC L, versions 1-20 ---------------- */
var QR=(function(){
  var EXP=new Array(512),LOG=new Array(256);
  (function(){var x=1,i;for(i=0;i<255;i++){EXP[i]=x;LOG[x]=i;x<<=1;if(x&256)x^=0x11d;}for(i=255;i<512;i++)EXP[i]=EXP[i-255];})();
  function mul(a,b){return (a===0||b===0)?0:EXP[LOG[a]+LOG[b]];}
  function genPoly(n){
    var g=[1],i,j;
    for(i=0;i<n;i++){var ng=[];for(j=0;j<g.length+1;j++)ng.push(0);
      for(j=0;j<g.length;j++){ng[j]^=g[j];ng[j+1]^=mul(g[j],EXP[i]);}g=ng;}
    return g;
  }
  function ecc(data,n){
    var g=genPoly(n),res=data.slice(),i,j;
    for(i=0;i<n;i++)res.push(0);
    for(i=0;i<data.length;i++){var f=res[i];if(!f)continue;for(j=0;j<g.length;j++)res[i+j]^=mul(g[j],f);}
    return res.slice(data.length);
  }
  var VER=[null,
    {e:7,b:[[1,19]]},{e:10,b:[[1,34]]},{e:15,b:[[1,55]]},{e:20,b:[[1,80]]},{e:26,b:[[1,108]]},
    {e:18,b:[[2,68]]},{e:20,b:[[2,78]]},{e:24,b:[[2,97]]},{e:30,b:[[2,116]]},{e:18,b:[[2,68],[2,69]]},
    {e:20,b:[[4,81]]},{e:24,b:[[2,92],[2,93]]},{e:26,b:[[4,107]]},{e:30,b:[[3,115],[1,116]]},
    {e:22,b:[[5,87],[1,88]]},{e:24,b:[[5,98],[1,99]]},{e:28,b:[[1,107],[5,108]]},
    {e:30,b:[[5,120],[1,121]]},{e:28,b:[[3,113],[4,114]]},{e:28,b:[[3,107],[5,108]]}];
  var ALIGN=[[],[],[6,18],[6,22],[6,26],[6,30],[6,34],[6,22,38],[6,24,42],[6,26,46],[6,28,50],
    [6,30,54],[6,32,58],[6,34,62],[6,26,46,66],[6,26,48,70],[6,26,50,74],[6,30,54,78],
    [6,30,56,82],[6,30,58,86],[6,34,62,90]];
  function dataCW(v){var s=0,b=VER[v].b;for(var i=0;i<b.length;i++)s+=b[i][0]*b[i][1];return s;}
  function utf8(str){
    if(window.TextEncoder) return Array.prototype.slice.call(new TextEncoder().encode(str));
    var out=[],i,c;
    for(i=0;i<str.length;i++){
      c=str.charCodeAt(i);
      if(c<128)out.push(c);
      else if(c<2048)out.push(192|c>>6,128|c&63);
      else if(c<55296||c>=57344)out.push(224|c>>12,128|c>>6&63,128|c&63);
      else{i++;var cp=65536+((c&1023)<<10)+(str.charCodeAt(i)&1023);
        out.push(240|cp>>18,128|cp>>12&63,128|cp>>6&63,128|cp&63);}
    }
    return out;
  }
  function pickVersion(len){
    for(var v=1;v<=20;v++){if(dataCW(v)*8 >= 4+(v<10?8:16)+len*8) return v;}
    return 0;
  }
  function makeCodewords(bytes,v){
    var bits=[],i,j;
    function put(val,len){for(var k=len-1;k>=0;k--)bits.push((val>>>k)&1);}
    put(4,4); put(bytes.length, v<10?8:16);
    for(i=0;i<bytes.length;i++)put(bytes[i],8);
    var cap=dataCW(v)*8;
    var term=Math.min(4,cap-bits.length);
    for(i=0;i<term;i++)bits.push(0);
    while(bits.length%8)bits.push(0);
    var pads=[236,17],pi=0;
    while(bits.length<cap){put(pads[pi%2],8);pi++;}
    var cw=[];
    for(i=0;i<bits.length;i+=8){var b=0;for(j=0;j<8;j++)b=(b<<1)|bits[i+j];cw.push(b);}
    var spec=VER[v],blocks=[],idx=0,s,bi;
    for(s=0;s<spec.b.length;s++){
      for(bi=0;bi<spec.b[s][0];bi++){
        var d=cw.slice(idx,idx+spec.b[s][1]); idx+=spec.b[s][1];
        blocks.push({d:d,e:ecc(d,spec.e)});
      }
    }
    var out=[],maxD=0;
    for(i=0;i<blocks.length;i++)maxD=Math.max(maxD,blocks[i].d.length);
    for(i=0;i<maxD;i++)for(bi=0;bi<blocks.length;bi++)if(i<blocks[bi].d.length)out.push(blocks[bi].d[i]);
    for(i=0;i<spec.e;i++)for(bi=0;bi<blocks.length;bi++)out.push(blocks[bi].e[i]);
    return out;
  }
  function writeFormat(m,size,mask){
    var data=(1<<3)|mask,rem=data,i;
    for(i=0;i<10;i++)rem=(rem<<1)^((rem>>>9)*0x537);
    var bits=((data<<10)|rem)^0x5412;
    function gb(x,k){return ((x>>>k)&1)!==0;}
    for(i=0;i<=5;i++)m[i][8]=gb(bits,i);
    m[7][8]=gb(bits,6); m[8][8]=gb(bits,7); m[8][7]=gb(bits,8);
    for(i=9;i<15;i++)m[8][14-i]=gb(bits,i);
    for(i=0;i<8;i++)m[8][size-1-i]=gb(bits,i);
    for(i=8;i<15;i++)m[size-15+i][8]=gb(bits,i);
    m[size-8][8]=true;
  }
  function maskFn(k,r,c){
    switch(k){
      case 0:return (r+c)%2===0;
      case 1:return r%2===0;
      case 2:return c%3===0;
      case 3:return (r+c)%3===0;
      case 4:return (Math.floor(r/2)+Math.floor(c/3))%2===0;
      case 5:return ((r*c)%2)+((r*c)%3)===0;
      case 6:return (((r*c)%2)+((r*c)%3))%2===0;
      default:return (((r+c)%2)+((r*c)%3))%2===0;
    }
  }
  function occurrences(hay,needle){var n=0,i=hay.indexOf(needle);while(i!==-1){n++;i=hay.indexOf(needle,i+1);}return n;}
  function penalty(m,size){
    var s=0,r,c,run,v,line;
    for(r=0;r<size;r++){run=1;for(c=1;c<size;c++){if(m[r][c]===m[r][c-1])run++;else{if(run>=5)s+=3+run-5;run=1;}}if(run>=5)s+=3+run-5;}
    for(c=0;c<size;c++){run=1;for(r=1;r<size;r++){if(m[r][c]===m[r-1][c])run++;else{if(run>=5)s+=3+run-5;run=1;}}if(run>=5)s+=3+run-5;}
    for(r=0;r<size-1;r++)for(c=0;c<size-1;c++){v=m[r][c];if(v===m[r][c+1]&&v===m[r+1][c]&&v===m[r+1][c+1])s+=3;}
    var p1='10111010000',p2='00001011101';
    for(r=0;r<size;r++){line='';for(c=0;c<size;c++)line+=m[r][c]?'1':'0';s+=40*(occurrences(line,p1)+occurrences(line,p2));}
    for(c=0;c<size;c++){line='';for(r=0;r<size;r++)line+=m[r][c]?'1':'0';s+=40*(occurrences(line,p1)+occurrences(line,p2));}
    var dark=0;
    for(r=0;r<size;r++)for(c=0;c<size;c++)if(m[r][c])dark++;
    s+=Math.floor(Math.abs(dark*100/(size*size)-50)/5)*10;
    return s;
  }
  function build(text){
    var bytes=utf8(String(text||'')),v=pickVersion(bytes.length);
    if(!v)return null;
    var cw=makeCodewords(bytes,v),size=v*4+17,r,c,i,j;
    var m=[],res=[];
    for(r=0;r<size;r++){m.push(new Array(size).fill(false));res.push(new Array(size).fill(false));}
    function set(rr,cc,d){m[rr][cc]=d;res[rr][cc]=true;}
    function finder(r0,c0){
      for(var dr=-4;dr<=4;dr++)for(var dc=-4;dc<=4;dc++){
        var rr=r0+dr,cc=c0+dc;
        if(rr<0||rr>=size||cc<0||cc>=size)continue;
        var dist=Math.max(Math.abs(dr),Math.abs(dc));
        set(rr,cc,dist!==2&&dist!==4);
      }
    }
    finder(3,3); finder(3,size-4); finder(size-4,3);
    for(i=0;i<size;i++){if(!res[6][i])set(6,i,i%2===0);if(!res[i][6])set(i,6,i%2===0);}
    var ap=ALIGN[v];
    for(i=0;i<ap.length;i++)for(j=0;j<ap.length;j++){
      if((i===0&&j===0)||(i===0&&j===ap.length-1)||(i===ap.length-1&&j===0))continue;
      for(var dr=-2;dr<=2;dr++)for(var dc=-2;dc<=2;dc++)
        set(ap[i]+dr,ap[j]+dc,Math.max(Math.abs(dr),Math.abs(dc))!==1);
    }
    writeFormat(m,size,0);
    for(r=0;r<size;r++)for(c=0;c<size;c++){
      if((r<=8&&c===8)||(c<=8&&r===8)||(r===8&&c>=size-8)||(c===8&&r>=size-8))res[r][c]=true;
    }
    res[size-8][8]=true;
    if(v>=7){
      var rem=v;
      for(i=0;i<12;i++)rem=(rem<<1)^((rem>>>11)*0x1F25);
      var vb=(v<<12)|rem;
      for(i=0;i<18;i++){
        var bit=((vb>>>i)&1)!==0,a=size-11+i%3,b=Math.floor(i/3);
        set(b,a,bit); set(a,b,bit);
      }
    }
    var bitsArr=[];
    for(i=0;i<cw.length;i++)for(j=7;j>=0;j--)bitsArr.push((cw[i]>>>j)&1);
    var bi=0,up=true;
    for(var col=size-1;col>0;col-=2){
      if(col===6)col--;
      for(var k=0;k<size;k++){
        var row=up?size-1-k:k;
        for(var cc=0;cc<2;cc++){
          var x=col-cc;
          if(res[row][x])continue;
          m[row][x]= bi<bitsArr.length ? bitsArr[bi++]===1 : false;
        }
      }
      up=!up;
    }
    var best=null,bestScore=Infinity;
    for(var mk=0;mk<8;mk++){
      var cand=[];
      for(r=0;r<size;r++)cand.push(m[r].slice());
      for(r=0;r<size;r++)for(c=0;c<size;c++)if(!res[r][c]&&maskFn(mk,r,c))cand[r][c]=!cand[r][c];
      writeFormat(cand,size,mk);
      var sc=penalty(cand,size);
      if(sc<bestScore){bestScore=sc;best=cand;}
    }
    return best;
  }
  function svg(matrix,px,quiet){
    var n=matrix.length,dim=n+quiet*2,d='',r,c;
    for(r=0;r<n;r++)for(c=0;c<n;c++)if(matrix[r][c])d+='M'+(c+quiet)+' '+(r+quiet)+'h1v1h-1z';
    return '<svg xmlns="http://www.w3.org/2000/svg" width="'+px+'" height="'+px+'" viewBox="0 0 '+dim+' '+dim+'" shape-rendering="crispEdges">'+
      '<rect width="'+dim+'" height="'+dim+'" fill="#ffffff"/><path d="'+d+'" fill="#070b16"/></svg>';
  }
  function png(matrix,px,quiet){
    var n=matrix.length,dim=n+quiet*2,scale=Math.max(2,Math.floor(px/dim));
    var cv=document.createElement('canvas');
    cv.width=dim*scale; cv.height=dim*scale;
    var ctx=cv.getContext('2d');
    ctx.fillStyle='#ffffff'; ctx.fillRect(0,0,cv.width,cv.height);
    ctx.fillStyle='#070b16';
    for(var r=0;r<n;r++)for(var c=0;c<n;c++)if(matrix[r][c])ctx.fillRect((c+quiet)*scale,(r+quiet)*scale,scale,scale);
    return cv;
  }
  return {build:build,svg:svg,png:png};
})();

/* ============================ QR modal ============================ */
var qrState={matrix:null,value:'',size:300,quiet:4};
function qrTargets(){
  var list=[{id:'sub',label:t('tgtSub'),value:D.subUrl}];
  D.protocols.forEach(function(p){list.push({id:p.id,label:t('tgtLink',{name:p.name}),value:p.link});});
  if(D.allBase64)list.push({id:'b64',label:t('tgtB64'),value:D.allBase64});
  return list;
}
function fillQrTargets(sel){
  var s=$('#qrTarget'); if(!s)return;
  var keep=sel||s.value||'sub';
  s.innerHTML='';
  qrTargets().forEach(function(x){
    var o=document.createElement('option'); o.value=x.id; o.textContent=x.label; s.appendChild(o);
  });
  var found=false;
  Array.prototype.forEach.call(s.options,function(o){if(o.value===keep)found=true;});
  s.value=found?keep:'sub';
}
function renderQr(){
  var box=$('#qrBox'); if(!box)return;
  var list=qrTargets(),x=null,sel=$('#qrTarget')?$('#qrTarget').value:'sub';
  for(var i=0;i<list.length;i++)if(list[i].id===sel)x=list[i];
  if(!x)x=list[0];
  qrState.value=x.value;
  var m=QR.build(x.value);
  qrState.matrix=m;
  var pb=$('#qrPng'),sb=$('#qrSvg');
  if(!m){
    box.innerHTML='<div class="qr-err">'+t('qrTooLong')+'</div>';
    setText('#qrSub',x.label);
    if(pb)pb.disabled=true;
    if(sb)sb.disabled=true;
    return;
  }
  if(pb)pb.disabled=false;
  if(sb)sb.disabled=false;
  box.innerHTML=QR.svg(m,qrState.size,qrState.quiet);
  setText('#qrSub',x.label+' · '+x.value.length+' '+plural(x.value.length,t('charForms')));
}
var lastFocus=null;
function openModal(sel){
  var m=$(sel); if(!m)return;
  lastFocus=document.activeElement;
  var sc=$('#scrim'); if(sc)sc.hidden=false;
  m.hidden=false;
  document.body.style.overflow='hidden';
  var f=m.querySelector('button,select,a'); if(f)f.focus();
}
function closeModals(){
  var sc=$('#scrim'); if(sc)sc.hidden=true;
  $$('.modal').forEach(function(m){m.hidden=true;});
  document.body.style.overflow='';
  if(lastFocus&&lastFocus.focus)lastFocus.focus();
  lastFocus=null;
}
function openQr(id){fillQrTargets(id||'sub');renderQr();openModal('#qrModal');}

on('#scrim','click',closeModals);
$$('[data-close]').forEach(function(b){b.addEventListener('click',closeModals);});
$$('.modal').forEach(function(m){m.addEventListener('click',function(e){if(e.target===m)closeModals();});});
document.addEventListener('keydown',function(e){if(e.key==='Escape')closeModals();});

on('#qrTarget','change',renderQr);
$$('#qrSizeSeg button').forEach(function(b){
  b.addEventListener('click',function(){
    qrState.size=parseInt(b.getAttribute('data-qrsize'),10);
    $$('#qrSizeSeg button').forEach(function(y){y.classList.toggle('is-on',y===b);});
    renderQr();
  });
});
on('#qrPng','click',function(){
  if(!qrState.matrix)return;
  var cv=QR.png(qrState.matrix,Math.max(600,qrState.size*2),qrState.quiet);
  var target=$('#qrTarget')?$('#qrTarget').value:'sub';
  var name='xray-sing-'+target+'.png';
  if(cv.toBlob){cv.toBlob(function(blob){if(blob)download(name,blob);},'image/png');}
  else{var a=document.createElement('a');a.href=cv.toDataURL('image/png');a.download=name;a.click();toast(t('toastSaved',{name:name}));}
});
on('#qrSvg','click',function(){
  if(!qrState.matrix)return;
  var target=$('#qrTarget')?$('#qrTarget').value:'sub';
  download('xray-sing-'+target+'.svg',QR.svg(qrState.matrix,qrState.size,qrState.quiet),'image/svg+xml');
});
on('#qrCopy','click',function(){copy(qrState.value,this);});

/* ============================ interactions ============================ */
document.addEventListener('click',function(e){
  var x=e.target;
  if(!x||!x.closest)return;
  var cp=x.closest('[data-copy]');
  if(cp){copy(cp.getAttribute('data-copy'),cp);return;}
  var qr=x.closest('[data-qr]');
  if(qr){openQr(qr.getAttribute('data-qr'));return;}
  var dt=x.closest('[data-details]');
  if(dt){
    var card=document.getElementById('node-'+dt.getAttribute('data-details'));
    if(card){var d=card.querySelector('details');if(d){d.open=!d.open;if(d.open)d.scrollIntoView({block:'nearest',behavior:'smooth'});}}
    return;
  }
  var eye=x.closest('[data-eye]');
  if(eye){prefs.secrets=!prefs.secrets;persist();applySecrets();toast(t(prefs.secrets?'toastSecretsOn':'toastSecretsOff'));return;}
  var th=x.closest('[data-theme-set]');
  if(th){prefs.theme=th.getAttribute('data-theme-set');persist();applyTheme();return;}
  var jump=x.closest('[data-jump]');
  if(jump){
    var el=document.getElementById('node-'+jump.getAttribute('data-jump'));
    if(el){el.scrollIntoView({behavior:'smooth',block:'center'});el.classList.add('is-hot');setTimeout(function(){el.classList.remove('is-hot');},1400);}
  }
});
$$('.sch-node[data-jump]').forEach(function(g){
  var id=g.getAttribute('data-jump');
  g.addEventListener('mouseenter',function(){var c=document.getElementById('node-'+id);if(c)c.classList.add('is-hot');});
  g.addEventListener('mouseleave',function(){var c=document.getElementById('node-'+id);if(c)c.classList.remove('is-hot');});
});

on('#secretSw','click',function(){prefs.secrets=!prefs.secrets;persist();applySecrets();});
on('#motionSw','click',function(){prefs.motion=!prefs.motion;persist();applyMotion();});
on('#probeSw','click',function(){
  prefs.probe=!prefs.probe;persist();
  setSwitch(this,prefs.probe,t(prefs.probe?'swAuto':'swPaused'));
  if(prefs.probe){probe();schedule();}else{clearTimeout(probeTimer);}
});
on('#intervalSel','change',function(){
  prefs.interval=parseInt(this.value,10)||10000;persist();if(prefs.probe)schedule();
});
on('#probeNow','click',function(){
  probe();
  var b=this; b.classList.add('is-done'); setTimeout(function(){b.classList.remove('is-done');},600);
});
on('#resetBtn','click',function(){
  prefs={theme:'dark',secrets:true,motion:true,probe:true,interval:10000};
  persist();applyTheme();applyI18n();applySecrets();applyMotion();
  schedule();toast(t('toastReset'));
});
on('#dlBtn','click',function(){
  var parts=[D.subUrl,''];
  D.protocols.forEach(function(p){parts.push('# '+p.name);parts.push(p.link);parts.push('');});
  download('xray-sing-links.txt',parts.join('\\n'));
});

/* ============================ telemetry ============================ */
var samples=[],misses=0,total=0,probeTimer=null,probing=false;
function drawSpark(){
  var path=$('#sparkPath'),area=$('#sparkArea'),dot=$('#sparkDot'),empty=$('#sparkEmpty');
  if(!path)return;
  var vals=[];
  samples.forEach(function(s){if(s.ms!==null)vals.push(s.ms);});
  if(!vals.length){
    if(empty)empty.classList.remove('is-off');
    path.setAttribute('d','');
    if(area)area.setAttribute('d','');
    if(dot)dot.setAttribute('cx','-10');
    setText('#latLoss',(total?Math.round(misses*100/total):0)+'%');
    return;
  }
  if(empty)empty.classList.add('is-off');
  var W=600,H=160,pad=12;
  var max=Math.max.apply(null,vals),min=Math.min.apply(null,vals);
  var span=Math.max(max-min,Math.max(8,max*0.25));
  var lo=Math.max(0,min-span*0.25),hi=max+span*0.25;
  var n=samples.length,stepX=n>1?W/(n-1):W,pts=[],last=null;
  for(var i=0;i<n;i++){
    var s=samples[i];
    if(s.ms===null)continue;
    var xx=n>1?i*stepX:W/2;
    var yy=pad+(H-pad*2)*(1-(s.ms-lo)/(hi-lo||1));
    pts.push([xx,yy]);last=[xx,yy];
  }
  if(!pts.length)return;
  var d;
  if(pts.length===1){
    d='M0 '+pts[0][1].toFixed(1)+' L'+W+' '+pts[0][1].toFixed(1);
    last=[W,pts[0][1]];
  }else{
    d='M'+pts[0][0].toFixed(1)+' '+pts[0][1].toFixed(1);
    for(var j=1;j<pts.length;j++){
      var p0=pts[j-1],p1=pts[j],cx=(p0[0]+p1[0])/2;
      d+=' C'+cx.toFixed(1)+' '+p0[1].toFixed(1)+','+cx.toFixed(1)+' '+p1[1].toFixed(1)+','+p1[0].toFixed(1)+' '+p1[1].toFixed(1);
    }
  }
  path.setAttribute('d',d);
  if(area)area.setAttribute('d',d+' L'+last[0].toFixed(1)+' '+H+' L'+pts[0][0].toFixed(1)+' '+H+' Z');
  if(dot){dot.setAttribute('cx',last[0].toFixed(1));dot.setAttribute('cy',last[1].toFixed(1));}
  var sum=0;for(var q=0;q<vals.length;q++)sum+=vals[q];
  setText('#latNow',Math.round(vals[vals.length-1]));
  setText('#latAvg',Math.round(sum/vals.length)+'ms');
  setText('#latMin',Math.round(min)+'ms');
  setText('#latMax',Math.round(max)+'ms');
  setText('#latLoss',(total?Math.round(misses*100/total):0)+'%');
  setText('#latencyText',Math.round(vals[vals.length-1])+' ms');
}
function probe(){
  if(probing)return;
  probing=true;
  var hasPerf=!!(window.performance&&performance.now);
  var t0=hasPerf?performance.now():Date.now();
  var bar=$('#tbProgress'); if(bar)bar.style.width='35%';
  var ctrl=window.AbortController?new AbortController():null;
  var to=setTimeout(function(){if(ctrl)ctrl.abort();},6000);
  fetch('/healthz',{cache:'no-store',signal:ctrl?ctrl.signal:undefined})
    .then(function(r){if(!r.ok)throw new Error('bad');return r.json();})
    .then(function(j){
      clearTimeout(to);
      var now=hasPerf?performance.now():Date.now();
      var ms=Math.max(1,Math.round(now-t0));
      total++;samples.push({ms:ms});
      if(samples.length>48)samples.shift();
      lastHealth=j;
      lastProbeOk=(j.core==='running');
      lastProbeTime=new Date().toLocaleTimeString(LANG==='ru'?'ru-RU':'en-GB');
      setText('#sbCount',(j.protocols||D.protocols.length)+' '+plural(j.protocols||D.protocols.length,t('protoForms')));
      renderStatus();renderFacts();drawSpark();
      if(bar){bar.style.width='100%';setTimeout(function(){bar.style.width='0';},420);}
    })
    .catch(function(){
      clearTimeout(to);
      total++;misses++;samples.push({ms:null});
      if(samples.length>48)samples.shift();
      lastProbeOk=false;lastProbeTime=null;
      renderStatus();renderFacts();drawSpark();
      if(bar)bar.style.width='0';
    })
    .then(function(){probing=false;});
}
function schedule(){
  clearTimeout(probeTimer);
  if(!prefs.probe)return;
  probeTimer=setTimeout(function(){if(!document.hidden)probe();schedule();},prefs.interval);
}
document.addEventListener('visibilitychange',function(){if(!document.hidden&&prefs.probe)probe();});

/* ============================ nav ============================ */
var navLinks=$$('[data-nav]');
if(window.IntersectionObserver){
  var io=new IntersectionObserver(function(entries){
    entries.forEach(function(en){
      if(!en.isIntersecting)return;
      var id=en.target.id;
      navLinks.forEach(function(a){a.classList.toggle('is-active',a.getAttribute('href')==='#'+id);});
    });
  },{rootMargin:'-70px 0px -60% 0px',threshold:0});
  ['nodes','telemetry'].forEach(function(id){var el=document.getElementById(id);if(el)io.observe(el);});
}

/* ============================ boot ============================ */
applyTheme();
applyI18n();
applySecrets();
applyMotion();
fillQrTargets('sub');
setTimeout(function(){var f=$('#sbMeterFill');if(f)f.style.width=Math.min(100,(D.protocols.length/2)*100)+'%';},250);
probe();
schedule();
})();
`;
    }
}

// ============================ MAIN APPLICATION ==============================
class Application {
    static async initialize() {
        migrateLayout();
        SystemUtils.ensureDirectory(CONFIG.FILE_PATH);
        SystemUtils.ensureDirectory(RUNTIME_DIR);
        Logger.enableFile();
        if (state.maskActive && CONFIG.WIPE_LOG_FILE) Logger.rotateToDecoyFile();
        loadSecrets();
        Logger.success(`Data directory: ${CONFIG.FILE_PATH}`);
        Logger.info(`State file: ${PATHS.SECRETS}`);
    }
    static activateMask() {
        if (state.maskActive || state.shuttingDown) return;
        state.maskActive = true;
        Logger.fileOnly('Real-log window closed — console switched to service view');
        Logger.clearConsole();
        if (CONFIG.WIPE_LOG_FILE) Logger.rotateToDecoyFile();
        void Decoy.resume();
    }
    static async start() {
        if (CONFIG.CAMOUFLAGE) {
            if (CONFIG.REAL_LOG_WINDOW > 0) {
                state.maskActive = false;
                const t = setTimeout(() => this.activateMask(), CONFIG.REAL_LOG_WINDOW * 1000);
                if (t.unref) t.unref();
            } else {
                state.maskActive = true;
                void Decoy.startup();
            }
        }

        Logger.header(`${CONFIG.PANEL_NAME} starting`);
        await this.initialize();
        if (CONFIG.ENABLE_SYSCTL) SystemUtils.applySystemOptimizations();

        Logger.step('[1/2] Starting core...');
        const ok = await SbManager.initialize();
        if (ok) await SbManager.generateLinks();
        else Logger.error('Core failed to initialize — HTTP listener will start anyway');

        Logger.step('[2/2] Starting HTTP listener...');
        await HttpServer.startServer();
        await this.saveLinks();
        if (!CONFIG.CAMOUFLAGE) this.scheduleConsoleClear();
    }
    static async saveLinks() {
        const host = hostForUrl(await SbManager.getServerHost());
        const webUrl = `http://${host}:${CONFIG.PORT}/${CONFIG.SUB_PATH}`;

        try {
            const lines = [
                `Panel: ${CONFIG.PANEL_NAME}`,
                `Web: ${webUrl}`, '',
                '=== Hysteria2 ===', ...state.hy2Links, '',
                '=== VLESS-WS ===', ...state.vlessLinks, '',
                '=== Base64 (all) ===', state.allBase64
            ];
            fs.writeFileSync(PATHS.LINKS, lines.join('\n') + '\n', { mode: 0o600 });
            try { fs.chmodSync(PATHS.LINKS, 0o600); } catch { /* ignore */ }
        } catch { /* silent */ }

        Logger.fileOnly(`Panel: ${webUrl}`);
        state.hy2Links.forEach((l) => Logger.fileOnly(`HY2: ${l}`));
        state.vlessLinks.forEach((l) => Logger.fileOnly(`VLESS: ${l}`));

        if (state.maskActive) return;

        console.log('');
        Logger.header('READY');
        console.log(`${COLORS.bright}${COLORS.green}  ${CONFIG.PANEL_NAME} is running${COLORS.reset}`);
        console.log('');
        console.log(`${COLORS.bright}  Web panel / subscription${COLORS.reset}`);
        console.log(`  ${COLORS.yellow}${webUrl}${COLORS.reset}`);
        console.log('');
        if (state.hy2Links.length) {
            console.log(`${COLORS.bright}  Hysteria2${COLORS.reset}`);
            state.hy2Links.forEach((l) => console.log(`  ${COLORS.white}${l}${COLORS.reset}`));
            console.log('');
        }
        if (state.vlessLinks.length) {
            console.log(`${COLORS.bright}  VLESS-WS${COLORS.reset}`);
            state.vlessLinks.forEach((l) => console.log(`  ${COLORS.white}${l}${COLORS.reset}`));
            console.log('');
        }
        console.log(`${COLORS.dim}  Links also saved to: ${PATHS.LINKS}${COLORS.reset}`);
        if (CONFIG.CAMOUFLAGE && CONFIG.REAL_LOG_WINDOW > 0) {
            console.log(`${COLORS.dim}  Real logs visible for ${CONFIG.REAL_LOG_WINDOW}s, then console switches to service view${COLORS.reset}`);
        }
        console.log(`${COLORS.bright}${COLORS.cyan}${'━'.repeat(56)}${COLORS.reset}`);
        console.log('');
    }
    static scheduleConsoleClear() {
        const clearSec = envInt(180, ['CLEAR_CONSOLE_AFTER'], 0, 86400);
        if (clearSec <= 0) return;
        console.log(`${COLORS.dim}  Console will clear in ${clearSec}s...${COLORS.reset}`);
        const t = setTimeout(() => {
            Logger.clearConsole();
            console.log(`${COLORS.dim}  Console cleared. Links: ${PATHS.LINKS}${COLORS.reset}`);
        }, clearSec * 1000);
        if (t.unref) t.unref();
    }
}

// ========================= ERROR HANDLING & SHUTDOWN ========================
function shutdown(signal, exitCode) {
    if (state.shuttingDown) return;
    state.shuttingDown = true;
    Logger.info(`Received ${signal} — shutting down...`);
    Decoy.stop();
    try { if (state.httpServer) state.httpServer.close(); } catch { /* ignore */ }
    const child = state.sbProcess;
    if (child && child.exitCode === null) {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        child.once('exit', () => process.exit(exitCode));
    }
    setTimeout(() => {
        if (child && child.exitCode === null) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
        process.exit(exitCode);
    }, 3000).unref();
    if (!child || child.exitCode !== null) process.exit(exitCode);
}

process.on('SIGINT', () => shutdown('SIGINT', 130));
process.on('SIGTERM', () => shutdown('SIGTERM', 0));
process.on('uncaughtException', (err) => {
    Logger.error(`Uncaught Exception: ${err.stack || err.message}`);
    shutdown('uncaughtException', 1);
});
process.on('unhandledRejection', (reason) => {
    Logger.error(`Unhandled Rejection: ${reason instanceof Error ? (reason.stack || reason.message) : reason}`);
    shutdown('unhandledRejection', 1);
});

Application.start().catch((error) => {
    Logger.error(`Application failed to start: ${error.stack || error.message}`);
    process.exit(1);
});
