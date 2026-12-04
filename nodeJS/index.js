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
            payloadBytes: Buffer.byteLength(state.allBase64 || '', 'utf8'),
            localPort: CONFIG.VLESS_LOCAL_PORT
        };
    }
    static ICONS = {
        shield: '<path d="M12 3l7 3v5.5c0 4.3-2.9 8.2-7 9.5-4.1-1.3-7-5.2-7-9.5V6l7-3z"/>',
        home: '<path d="M3.5 11L12 4l8.5 7M6 9.5V20h12V9.5"/>',
        rocket: '<path d="M13.5 3.5c3.5 0 7 3.5 7 7 0 4-4 8-8.5 10l-2.5-2.5 1.5-3-3-3-3 1.5L2.5 11C4.5 6.5 9.5 3.5 13.5 3.5z"/><circle cx="14.5" cy="9.5" r="1.8"/>',
        network: '<rect x="9" y="3" width="6" height="5" rx="1.4"/><rect x="2.5" y="16" width="6" height="5" rx="1.4"/><rect x="15.5" y="16" width="6" height="5" rx="1.4"/><path d="M12 8v4M5.5 16v-2.5h13V16"/>',
        copy: '<rect x="9" y="9" width="11" height="11" rx="2.2"/><path d="M5 15H4.5A1.5 1.5 0 013 13.5v-9A1.5 1.5 0 014.5 3h9A1.5 1.5 0 0115 4.5V5"/>',
        check: '<path d="M4.5 12.5l5 5 10-11"/>',
        qr: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><path d="M14 14h3v3h-3zM20 14v3M14 20h7"/>',
        download: '<path d="M12 3v12M7 11l5 5 5-5M4 20h16"/>',
        eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>',
        eyeoff: '<path d="M4 4l16 16M9.5 9.7A3 3 0 0014.3 14.5M6.3 6.6C3.9 8.2 2.5 12 2.5 12s3.5 6.5 9.5 6.5c1.7 0 3.2-.5 4.4-1.2M18.6 15.2c1.9-1.6 2.9-3.2 2.9-3.2S18 5.5 12 5.5c-.8 0-1.5.1-2.2.3"/>',
        chevron: '<path d="M6 9l6 6 6-6"/>',
        chevr: '<path d="M9 6l6 6-6 6"/>',
        sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4"/>',
        moon: '<path d="M20 14.5A8.5 8.5 0 019.5 4a8.5 8.5 0 1010.5 10.5z"/>',
        auto: '<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5v17a8.5 8.5 0 000-17z" fill="currentColor" stroke="none"/>',
        activity: '<path d="M2.5 12h4l2.5-7 4 14 2.5-7h6"/>',
        clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5.2l3.2 2"/>',
        close: '<path d="M6 6l12 12M18 6L6 18"/>',
        sliders: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
        key: '<circle cx="8" cy="12" r="4"/><path d="M12 12h9M17 12v3M20 12v2.5"/>',
        server: '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>',
        zap: '<path d="M13 2L4.5 13.5H11l-1 8.5 8.5-11.5H12l1-8.5z"/>',
        info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 7.8h.01"/>',
        refresh: '<path d="M20 11a8 8 0 10-1.6 5.6M20 5v6h-6"/>',
        link: '<path d="M10 13.5a4 4 0 006 .5l2.5-2.5a4.2 4.2 0 00-6-6L11 7"/><path d="M14 10.5a4 4 0 00-6-.5L5.5 12.5a4.2 4.2 0 006 6L13 17"/>',
        search: '<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/>',
        menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
        layers: '<path d="M12 3.5l8.5 4.5-8.5 4.5L3.5 8 12 3.5z"/><path d="M3.5 12.2L12 16.7l8.5-4.5M3.5 16.2L12 20.7l8.5-4.5"/>',
        lock: '<rect x="5" y="10.5" width="14" height="9.5" rx="2.2"/><path d="M8 10.5V8a4 4 0 018 0v2.5"/>',
        box: '<path d="M12 3l8 4.2v9.6L12 21l-8-4.2V7.2L12 3z"/><path d="M4.3 7.4L12 11.6l7.7-4.2M12 11.6V21"/>',
        cpu: '<rect x="6" y="6" width="12" height="12" rx="2"/><rect x="9.5" y="9.5" width="5" height="5" rx="1"/><path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3"/>',
        layout: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.6"/>',
        monitor: '<rect x="3" y="4.5" width="18" height="12" rx="2"/><path d="M8.5 20h7M12 16.5V20"/>',
        globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.6 2.4 3.8 5.3 3.8 8.5s-1.2 6.1-3.8 8.5c-2.6-2.4-3.8-5.3-3.8-8.5S9.4 5.9 12 3.5z"/>'
    };

    static I18N = {
        en: {
            navHome: 'Home', grpStatus: 'Status', grpConnect: 'Connect',
            navDash: 'Dashboard', navPath: 'Network path', navNodes: 'Nodes & telemetry', navTel: 'Telemetry',
            navSub: 'Subscription', navConn: 'Connection details', navCustomize: 'Customize',
            search: 'Search pages', menu: 'Menu', close: 'Close',
            stLive: 'Live', stRefresh: 'Refreshing', stPaused: 'Paused', stOffline: 'Offline', stStart: 'Starting',
            hStart: 'Checking the node...', hOk: 'Everything looks healthy', hWarn: 'Core is stopped', hBad: 'Node is not responding',
            hSub: '{brand} · {host} · {n} protocols',
            tLatency: 'Latency', tCore: 'Core', tProtocols: 'Protocols', tPort: 'Public port', tTls: 'TLS', tPayload: 'Payload',
            avg: 'avg', loss: 'loss', peak: 'peak', collecting: 'collecting samples...',
            running: 'Running', stopped: 'Stopped', activeN: '{n} active', shared: 'TCP + UDP · shared',
            trusted: 'Trusted', selfSigned: 'Self-signed', verifyOn: 'certificate is verified', allowInsecure: 'allowInsecure required',
            payloadSub: 'Base64 · {n} links', upFor: 'up {t}',
            pathTitle: 'Network path', pathClient: 'Client', pathAnyApp: 'Any proxy app', pathImport: 'imports subscription',
            pathThis: 'This node', pathOut: 'Outbound', pathInternet: 'Internet', pathDirect: 'direct · no rules', pathRelay: 'relay → 127.0.0.1:{p}',
            telTitle: 'Telemetry', telRtt: 'Round trip', telJit: 'Jitter', telCollecting: 'RTT · {n} samples',
            noData: 'no data', uptime: 'uptime', lastProbe: 'last probe', samples: 'samples', never: 'never', failed: 'failed',
            nodesTitle: 'Nodes', up: 'Up', down: 'Down',
            hy2Tagline: 'UDP · QUIC · Brutal congestion control', vlessTagline: 'TCP · WebSocket · same public port',
            btnCopyLink: 'Copy link', btnDetails: 'Details', copyField: 'Copy value', toggleSecrets: 'Show / hide secrets',
            subTitle: 'Subscription', subLabel: 'Subscription URL', subHint: 'browsers → this page · clients → Base64',
            btnCopyUrl: 'Copy URL', btnCopyB64: 'Copy Base64', btnExport: 'Export', btnRaw: 'Raw',
            chipFormat: 'plain text · Base64', subAuto: 'auto-update every 6 h', linksN: '{n} links', bytesN: '{n} B',
            scanCap: 'Scan in your client',
            cfgTitle: 'Connection details', connUri: 'Connection URI', emptyNodes: 'Links are still being generated. Refresh in a moment.',
            valNone: 'none', mbps: 'Mbps',
            fld_address: 'Address', fld_port: 'Port', fld_password: 'Password', fld_sni: 'SNI', fld_obfs: 'Obfs', fld_obfsPassword: 'Obfs password',
            fld_alpn: 'ALPN', fld_insecure: 'Allow insecure', fld_bandwidth: 'Bandwidth', fld_uuid: 'UUID', fld_encryption: 'Encryption',
            fld_security: 'Security', fld_network: 'Network', fld_path: 'Path', fld_earlyData: 'Early data',
            setTitle: 'Customize', setAppearance: 'Appearance', setTheme: 'Theme', themeDark: 'Dark', themeLight: 'Light', themeAuto: 'Auto',
            setAccent: 'Accent', setDensity: 'Density', densCozy: 'Comfortable', densCompact: 'Compact',
            setBehavior: 'Behavior', setSecrets: 'Show secrets', setMotion: 'Animations', setProbe: 'Live probe', setInterval: 'Interval',
            secN: '{n} s', btnProbeNow: 'Probe now', btnReset: 'Reset',
            palPlaceholder: 'Type a command or page...', palEmpty: 'Nothing found',
            actCopyUrl: 'Copy subscription URL', actCopyB64: 'Copy Base64 payload', actQr: 'Show QR code', actExport: 'Export links',
            actRaw: 'Open raw subscription', actProbe: 'Probe now', actTheme: 'Toggle theme', actSecrets: 'Toggle secrets',
            qrTitle: 'Scan to import', qrSize: 'Code size', qrTarget: 'Target', qrCopyValue: 'Copy value',
            qrTooLong: 'This value is too long for a QR code.<br>Use <b>Copy value</b> instead.', chars: 'chars',
            tgtSub: 'Subscription URL', tgtLink: '{name} link', tgtB64: 'Base64 payload',
            toastCopied: 'Copied to clipboard', toastCopyFail: 'Copy failed - select manually', toastNothing: 'Nothing to copy',
            toastSaved: 'Saved {name}', toastDlFail: 'Download unavailable', toastSecretsOn: 'Secrets visible', toastSecretsOff: 'Secrets hidden',
            toastReset: 'Settings reset', btnCopied: 'Copied',
            uD: 'd', uH: 'h', uM: 'm', uS: 's',
            noscript: 'This panel needs JavaScript. Your subscription URL:'
        },
        ru: {
            navHome: 'Главная', grpStatus: 'Статус', grpConnect: 'Подключение',
            navDash: 'Обзор', navPath: 'Путь трафика', navNodes: 'Узлы и телеметрия', navTel: 'Телеметрия',
            navSub: 'Подписка', navConn: 'Параметры подключения', navCustomize: 'Настроить',
            search: 'Поиск по панели', menu: 'Меню', close: 'Закрыть',
            stLive: 'В сети', stRefresh: 'Обновление', stPaused: 'Пауза', stOffline: 'Недоступен', stStart: 'Запуск',
            hStart: 'Проверяем узел...', hOk: 'Всё работает штатно', hWarn: 'Ядро остановлено', hBad: 'Узел не отвечает',
            hSub: '{brand} · {host} · протоколов: {n}',
            tLatency: 'Задержка', tCore: 'Ядро', tProtocols: 'Протоколы', tPort: 'Публичный порт', tTls: 'TLS', tPayload: 'Данные',
            avg: 'сред', loss: 'потери', peak: 'пик', collecting: 'сбор данных...',
            running: 'Работает', stopped: 'Остановлено', activeN: 'Активно: {n}', shared: 'TCP + UDP · общий',
            trusted: 'Доверенный', selfSigned: 'Самоподписанный', verifyOn: 'сертификат проверяется', allowInsecure: 'нужен allowInsecure',
            payloadSub: 'Base64 · ссылок: {n}', upFor: 'аптайм {t}',
            pathTitle: 'Путь трафика', pathClient: 'Клиент', pathAnyApp: 'Любое приложение', pathImport: 'импорт подписки',
            pathThis: 'Этот узел', pathOut: 'Выход', pathInternet: 'Интернет', pathDirect: 'напрямую · без правил', pathRelay: 'ретрансляция → 127.0.0.1:{p}',
            telTitle: 'Телеметрия', telRtt: 'Задержка', telJit: 'Джиттер', telCollecting: 'RTT · точек: {n}',
            noData: 'нет данных', uptime: 'аптайм', lastProbe: 'проверка', samples: 'точек', never: 'ещё не было', failed: 'ошибка',
            nodesTitle: 'Узлы', up: 'В сети', down: 'Недоступен',
            hy2Tagline: 'UDP · QUIC · контроль перегрузки Brutal', vlessTagline: 'TCP · WebSocket · тот же публичный порт',
            btnCopyLink: 'Копировать', btnDetails: 'Подробнее', copyField: 'Копировать значение', toggleSecrets: 'Показать / скрыть секреты',
            subTitle: 'Подписка', subLabel: 'URL подписки', subHint: 'браузеры → эта страница · клиенты → Base64',
            btnCopyUrl: 'Копировать URL', btnCopyB64: 'Копировать Base64', btnExport: 'Экспорт', btnRaw: 'Raw',
            chipFormat: 'текст · Base64', subAuto: 'автообновление каждые 6 ч', linksN: 'ссылок: {n}', bytesN: '{n} Б',
            scanCap: 'Сканируйте в клиенте',
            cfgTitle: 'Параметры подключения', connUri: 'Ссылка подключения', emptyNodes: 'Ссылки ещё генерируются. Обновите страницу через минуту.',
            valNone: 'нет', mbps: 'Мбит/с',
            fld_address: 'Адрес', fld_port: 'Порт', fld_password: 'Пароль', fld_sni: 'SNI', fld_obfs: 'Obfs', fld_obfsPassword: 'Пароль obfs',
            fld_alpn: 'ALPN', fld_insecure: 'Allow insecure', fld_bandwidth: 'Полоса', fld_uuid: 'UUID', fld_encryption: 'Шифрование',
            fld_security: 'Защита', fld_network: 'Сеть', fld_path: 'Путь', fld_earlyData: 'Early data',
            setTitle: 'Настройка', setAppearance: 'Оформление', setTheme: 'Тема', themeDark: 'Тёмная', themeLight: 'Светлая', themeAuto: 'Авто',
            setAccent: 'Акцент', setDensity: 'Плотность', densCozy: 'Свободно', densCompact: 'Компактно',
            setBehavior: 'Поведение', setSecrets: 'Показывать секреты', setMotion: 'Анимации', setProbe: 'Живая проверка', setInterval: 'Интервал',
            secN: '{n} с', btnProbeNow: 'Проверить', btnReset: 'Сбросить',
            palPlaceholder: 'Команда или раздел...', palEmpty: 'Ничего не найдено',
            actCopyUrl: 'Копировать URL подписки', actCopyB64: 'Копировать Base64', actQr: 'Показать QR-код', actExport: 'Экспорт ссылок',
            actRaw: 'Открыть raw-подписку', actProbe: 'Проверить сейчас', actTheme: 'Сменить тему', actSecrets: 'Показать / скрыть секреты',
            qrTitle: 'Сканируйте для импорта', qrSize: 'Размер', qrTarget: 'Что кодируем', qrCopyValue: 'Копировать',
            qrTooLong: 'Значение слишком длинное для QR-кода.<br>Используйте <b>Копировать</b>.', chars: 'симв.',
            tgtSub: 'URL подписки', tgtLink: 'ссылка {name}', tgtB64: 'Base64 целиком',
            toastCopied: 'Скопировано в буфер', toastCopyFail: 'Не удалось скопировать - выделите вручную', toastNothing: 'Нечего копировать',
            toastSaved: 'Сохранено: {name}', toastDlFail: 'Скачивание недоступно', toastSecretsOn: 'Секреты показаны', toastSecretsOff: 'Секреты скрыты',
            toastReset: 'Настройки сброшены', btnCopied: 'Готово',
            uD: 'д', uH: 'ч', uM: 'м', uS: 'с',
            noscript: 'Для работы панели нужен JavaScript. Ваш URL подписки:'
        }
    };

    static icon(name, cls) {
        return `<svg class="ic${cls ? ' ' + cls : ''}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
    }

    static generateHtml(subUrl, lang) {
        const data = this.panelData(subUrl, lang);
        const dict = this.I18N[data.lang] || this.I18N.en;
        data.t = dict;
        const json = JSON.stringify(data)
            .replace(/</g, '\\u003c').replace(/>/g, '\\u003e')
            .replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
        const T = (k) => this.escapeHtml(dict[k] !== undefined ? dict[k] : k);
        const ic = (n, c) => this.icon(n, c);
        const n = data.protocols.length;
        const brand = this.escapeHtml(data.brand);
        const host = this.escapeHtml(data.host);
        const sprite = Object.entries(this.ICONS)
            .map(([k, v]) => `<symbol id="i-${k}" viewBox="0 0 24 24">${v}</symbol>`).join('');
        const swatches = [['lime', '#c7f13a'], ['cyan', '#22d3ee'], ['violet', '#a78bfa'], ['amber', '#fbbf24'], ['rose', '#fb7185']]
            .map(([k, c]) => `<button class="sw" type="button" data-pref="accent" data-val="${k}" style="--c:${c}" aria-label="${k}"></button>`).join('');
        const intervals = [5000, 10000, 30000]
            .map((ms) => `<option value="${ms}">${this.escapeHtml(String(dict.secN).replace('{n}', ms / 1000))}</option>`).join('');
        const sw = (key, label) => `<div class="dr-row"><span>${T(label)}</span><button class="switch" type="button" role="switch" data-toggle="${key}" aria-checked="false"></button></div>`;
        const linksTxt = this.escapeHtml(String(dict.linksN).replace('{n}', n));
        const bytesTxt = this.escapeHtml(String(dict.bytesN).replace('{n}', data.payloadBytes));
        const plain = [subUrl, ...state.hy2Links, ...state.vlessLinks].map((l) => this.escapeHtml(l)).join('\n');

        return `<!DOCTYPE html>
<html lang="${data.lang}" data-theme="dark" data-accent="lime" data-density="cozy">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#09090b">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>${brand}</title>
<style>${this.getStyles()}</style>
</head>
<body>
<svg class="sprite" aria-hidden="true" focusable="false"><defs>${sprite}</defs></svg>
<div class="bg" aria-hidden="true"></div>

<aside class="side" id="side">
  <div class="side-brand"><span class="logo">${ic('shield')}</span><b>${brand}</b></div>
  <nav class="side-nav">
    <a class="nav-i" href="#top" data-nav="overview">${ic('home')}<span>${T('navHome')}</span></a>
    <div class="nav-g is-open">
      <button class="nav-i" type="button" data-navgroup>${ic('activity')}<span>${T('grpStatus')}</span>${ic('chevron', 'chev')}</button>
      <div class="nav-sub">
        <a href="#overview" data-nav="overview">${T('navDash')}</a>
        <a href="#path" data-nav="path">${T('navPath')}</a>
        <a href="#nodes" data-nav="nodes">${T('navNodes')}</a>
      </div>
    </div>
    <div class="nav-g is-open">
      <button class="nav-i" type="button" data-navgroup>${ic('link')}<span>${T('grpConnect')}</span>${ic('chevron', 'chev')}</button>
      <div class="nav-sub">
        <a href="#subscription" data-nav="subscription">${T('navSub')}</a>
        <a href="#config" data-nav="config">${T('navConn')}</a>
      </div>
    </div>
  </nav>
  <div class="side-foot">
    <button class="nav-i" type="button" data-open-settings>${ic('sliders')}<span>${T('navCustomize')}</span></button>
  </div>
</aside>
<div class="side-scrim" id="sideScrim" hidden></div>

<div class="main">
  <header class="top">
    <button class="icon-btn menu-btn" id="menuBtn" type="button" aria-label="${T('menu')}">${ic('menu')}</button>
    <div class="crumbs"><span id="crGroup">${T('grpStatus')}</span><i>›</i><b id="crPage">${T('navDash')}</b></div>
    <div class="top-r">
      <button class="search" id="searchBtn" type="button">${ic('search')}<span>${T('search')}</span><kbd>Ctrl K</kbd></button>
      <span class="pill is-idle" id="statusPill"><i></i><span id="statusText">${T('stStart')}</span></span>
      <span class="pill pill-brand"><b>${brand}</b><i class="sep"></i><span>${host}</span></span>
    </div>
    <div class="top-progress" id="tbProgress"></div>
  </header>

  <main class="page" id="top">
    <section id="overview">
      <div class="health is-start" id="health">
        <span class="ring"><i></i></span>
        <div class="health-t"><h1 id="hTitle">${T('hStart')}</h1><p id="hSub"></p></div>
        <button class="btn btn-line btn-sm" type="button" data-open-settings>${ic('layout')}<span>${T('navCustomize')}</span></button>
      </div>
      <div class="tiles" id="tiles"></div>
    </section>

    <section class="card path-card" id="path">
      <div class="card-h"><h2>${ic('activity')}${T('pathTitle')}</h2></div>
      <div class="path" id="pathWrap"></div>
    </section>

    <section class="row3 n${n}" id="nodes">
      <article class="card tel" id="telemetry">
        <div class="card-h"><h2>${ic('activity')}${T('telTitle')}</h2><span class="note" id="telNote"></span>
          <div class="grow"><div class="legend"><span style="--lg:var(--acc)">${T('telRtt')}</span><span style="--lg:#a78bfa">${T('telJit')}</span></div></div></div>
        <div id="telBody"></div>
      </article>
      <div id="nodeCards" style="display:contents"></div>
    </section>

    <section class="card sub" id="subscription">
      <div class="card-h"><h2>${ic('link')}${T('subTitle')}</h2><span class="note">${T('subHint')}</span></div>
      <div class="sub-grid">
        <div>
          <span class="lbl">${T('subLabel')}</span>
          <div class="url-box"><code>${this.escapeHtml(subUrl)}</code><button class="btn btn-solid btn-sm" type="button" data-copy-sub>${ic('copy')}<span>${T('btnCopyUrl')}</span></button></div>
          <div class="sub-act">
            <button class="btn btn-line" type="button" data-copy-b64-all>${ic('key')}<span>${T('btnCopyB64')}</span></button>
            <button class="btn btn-line" type="button" data-qr="sub">${ic('qr')}<span>QR</span></button>
            <button class="btn btn-line" type="button" data-act="exp">${ic('download')}<span>${T('btnExport')}</span></button>
            <a class="btn btn-ghost" href="${this.escapeHtml(subUrl)}?raw=1" target="_blank" rel="noopener">${ic('zap')}<span>${T('btnRaw')}</span></a>
          </div>
          <div class="chips"><span class="chip">${T('chipFormat')}</span><span class="chip">${T('subAuto')}</span><span class="chip">${linksTxt}</span><span class="chip">${bytesTxt}</span></div>
        </div>
        <div class="qr-wrap"><div class="qr-mini" id="qrMini" role="button" tabindex="0"></div><p class="qr-cap">${T('scanCap')}</p></div>
      </div>
    </section>

    <section class="card" id="config">
      <div class="card-h"><h2>${ic('key')}${T('cfgTitle')}</h2><div class="grow"><div class="tabs" id="cfgTabs"></div></div></div>
      <div id="cfgBody"></div>
    </section>

    <footer class="foot"><span>${brand}</span><i>·</i><span>${host}:${this.escapeHtml(String(data.port))}</span><i>·</i><span>HY2 UDP + VLESS TCP</span><i>·</i><span>sing-box ${this.escapeHtml(data.version)}</span></footer>
    <noscript><p>${T('noscript')}</p><pre>${plain}</pre></noscript>
  </main>
</div>

<div class="scrim" id="scrim" hidden></div>

<div class="modal" id="qrModal" hidden role="dialog" aria-modal="true" aria-labelledby="qrTitle">
  <div class="mcard">
    <header><h3 id="qrTitle">${T('qrTitle')}</h3><button class="icon-btn" type="button" data-close aria-label="${T('close')}">${ic('close')}</button></header>
    <div class="qr-stage"><div id="qrBox"></div></div>
    <p class="qr-sub" id="qrSub"></p>
    <div class="qr-ctl">
      <div class="field"><span class="lbl">${T('qrSize')}</span>
        <div class="seg" id="qrSizeSeg"><button type="button" data-qrsize="220">S</button><button type="button" data-qrsize="300" class="is-on">M</button><button type="button" data-qrsize="400">L</button></div></div>
      <div class="field"><span class="lbl">${T('qrTarget')}</span>
        <div class="select"><select id="qrTarget"></select>${ic('chevron')}</div></div>
    </div>
    <div class="m-act">
      <button class="btn btn-solid" type="button" id="qrPng">${ic('download')}<span>PNG</span></button>
      <button class="btn btn-line" type="button" id="qrSvg">${ic('download')}<span>SVG</span></button>
      <button class="btn btn-line" type="button" id="qrCopy">${ic('copy')}<span>${T('qrCopyValue')}</span></button>
    </div>
  </div>
</div>

<div class="modal top" id="palModal" hidden role="dialog" aria-modal="true" aria-label="${T('search')}">
  <div class="pal-card">
    <div class="pal-in">${ic('search')}<input id="palInput" type="text" autocomplete="off" spellcheck="false" placeholder="${T('palPlaceholder')}"><kbd>Esc</kbd></div>
    <div class="pal-list" id="palList" role="listbox"></div>
  </div>
</div>

<aside class="drawer" id="drawer" aria-label="${T('setTitle')}">
  <header><h3>${T('setTitle')}</h3><button class="icon-btn" type="button" data-close aria-label="${T('close')}">${ic('close')}</button></header>
  <div class="dr-body">
    <div class="dr-sec"><span class="lbl">${T('setAppearance')}</span>
      <div class="dr-row"><span>${T('setTheme')}</span>
        <div class="seg"><button type="button" data-pref="theme" data-val="dark">${ic('moon')}${T('themeDark')}</button><button type="button" data-pref="theme" data-val="light">${ic('sun')}${T('themeLight')}</button><button type="button" data-pref="theme" data-val="system">${ic('auto')}${T('themeAuto')}</button></div></div>
      <div class="dr-row"><span>${T('setAccent')}</span><div class="swatches">${swatches}</div></div>
      <div class="dr-row"><span>${T('setDensity')}</span>
        <div class="seg"><button type="button" data-pref="density" data-val="cozy">${T('densCozy')}</button><button type="button" data-pref="density" data-val="compact">${T('densCompact')}</button></div></div>
    </div>
    <div class="dr-sec"><span class="lbl">${T('setBehavior')}</span>
      ${sw('secrets', 'setSecrets')}
      ${sw('motion', 'setMotion')}
      ${sw('probe', 'setProbe')}
      <div class="dr-row"><span>${T('setInterval')}</span><div class="select"><select id="intervalSel">${intervals}</select>${ic('chevron')}</div></div>
      <div class="dr-row"><button class="btn btn-line btn-sm" type="button" id="probeNow">${ic('refresh')}<span>${T('btnProbeNow')}</span></button><button class="btn btn-ghost btn-sm" type="button" id="resetBtn">${T('btnReset')}</button></div>
    </div>
  </div>
</aside>

<div class="toast" id="toast" role="status" aria-live="polite">${ic('check')}<span id="toastText"></span></div>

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
  --bg:#09090b;--side:#0b0b0e;--surface:#101014;--surface2:#15151a;--raised:#1b1b21;
  --line:#1f1f26;--line2:#2c2c36;
  --text:#ececf1;--muted:#9b9ba8;--faint:#6c6c7a;
  --acc:#c7f13a;--acc-ink:#0b1000;
  --acc-soft:color-mix(in srgb,var(--acc) 13%,transparent);
  --acc-line:color-mix(in srgb,var(--acc) 40%,transparent);
  --acc-fg:var(--acc);
  --hy2:#4c9dff;--vless:#ff7b3d;--ok:#2dd4bf;--warn:#fbbf24;--bad:#fb7185;
  --side-w:212px;--top-h:48px;--r:12px;--pad:16px;--gap:14px;
  --sans:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Inter,"Helvetica Neue",Arial,sans-serif;
  --mono:ui-monospace,SFMono-Regular,"JetBrains Mono",Menlo,Consolas,"Liberation Mono",monospace;
  --shadow:0 18px 40px -22px rgba(0,0,0,.8);
  color-scheme:dark;
}
html[data-accent=cyan]{--acc:#22d3ee;--acc-ink:#031417}
html[data-accent=violet]{--acc:#a78bfa;--acc-ink:#0d0620}
html[data-accent=amber]{--acc:#fbbf24;--acc-ink:#1a1100}
html[data-accent=rose]{--acc:#fb7185;--acc-ink:#1d0509}
html[data-theme=light]{
  --bg:#f3f3f6;--side:#fff;--surface:#fff;--surface2:#f6f6f9;--raised:#fff;
  --line:#e7e7ee;--line2:#d6d6e0;
  --text:#14141a;--muted:#5d5d6c;--faint:#8e8e9c;
  --acc-fg:color-mix(in srgb,var(--acc) 48%,#000);
  --ok:#0d9488;--warn:#b7791f;--bad:#e11d48;
  --shadow:0 18px 40px -26px rgba(30,30,70,.35);
  color-scheme:light;
}
html[data-density=compact]{--pad:12px;--gap:10px}
html{scroll-behavior:smooth;-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:13px/1.5 var(--sans);-webkit-font-smoothing:antialiased;overflow-x:hidden;min-height:100vh;min-height:100dvh}
html[data-motion=off] *{animation:none!important;transition:none!important}
::selection{background:var(--acc-soft);color:var(--text)}
a{color:inherit;text-decoration:none}
h1,h2,h3{margin:0;line-height:1.15;letter-spacing:-.02em}
p{margin:0}
code{font-family:var(--mono)}
button{font-family:inherit}
:focus-visible{outline:2px solid var(--acc);outline-offset:2px;border-radius:8px}
*{scrollbar-width:thin;scrollbar-color:var(--line2) transparent}
.sprite{position:absolute;width:0;height:0;overflow:hidden}
.ic{width:16px;height:16px;flex:none;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.bg{position:fixed;inset:0;z-index:0;pointer-events:none;
  background:radial-gradient(900px 380px at 62% -8%,color-mix(in srgb,var(--acc) 7%,transparent),transparent 70%),
             radial-gradient(700px 320px at 8% 108%,color-mix(in srgb,var(--hy2) 5%,transparent),transparent 70%)}

/* ---------- sidebar ---------- */
.side{position:fixed;inset:0 auto 0 0;width:var(--side-w);background:var(--side);border-right:1px solid var(--line);display:flex;flex-direction:column;z-index:70;transition:transform .28s cubic-bezier(.2,.8,.2,1)}
.side-brand{height:var(--top-h);display:flex;align-items:center;gap:11px;padding:0 14px;border-bottom:1px solid var(--line)}
.logo{width:30px;height:30px;border-radius:8px;display:grid;place-items:center;background:var(--acc);color:var(--acc-ink);flex:none}
.logo .ic{width:17px;height:17px;stroke-width:2}
.side-brand b{font-size:13px;font-weight:700;letter-spacing:-.01em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.side-nav{padding:12px 10px;display:flex;flex-direction:column;gap:3px;overflow-y:auto;flex:1}
.nav-i{display:flex;align-items:center;gap:11px;height:38px;padding:0 12px;border-radius:9px;color:var(--muted);font-weight:600;font-size:13px;cursor:pointer;border:0;background:none;width:100%;text-align:left;transition:.15s;position:relative}
.nav-i:hover{color:var(--text);background:var(--surface2)}
.nav-i .ic{width:17px;height:17px}
.nav-i .chev{margin-left:auto;width:14px;height:14px;transition:transform .2s}
.nav-g.is-open>.nav-i .chev{transform:rotate(180deg)}
.nav-g.has-active>.nav-i{color:var(--acc-fg);background:var(--acc-soft)}
.nav-g.has-active>.nav-i::before{content:"";position:absolute;left:-10px;top:8px;bottom:8px;width:3px;border-radius:0 3px 3px 0;background:var(--acc)}
.nav-sub{display:none;margin:4px 0 8px 22px;border-left:1px solid var(--line)}
.nav-g.is-open .nav-sub{display:block}
.nav-sub a{display:block;padding:6px 14px;font-size:12.5px;font-weight:500;color:var(--muted);position:relative;transition:.15s}
.nav-sub a:hover{color:var(--text)}
.nav-sub a.is-active{color:var(--acc-fg);font-weight:650}
.nav-sub a.is-active::before{content:"";position:absolute;left:-1px;top:5px;bottom:5px;width:2px;background:var(--acc);border-radius:2px}
.side-foot{padding:10px;border-top:1px solid var(--line);display:flex;flex-direction:column;gap:3px}
.side-scrim{position:fixed;inset:0;z-index:65;background:rgba(0,0,0,.6);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);animation:fade .2s}
@keyframes fade{from{opacity:0}to{opacity:1}}

/* ---------- topbar ---------- */
.main{margin-left:var(--side-w);position:relative;z-index:1;min-height:100vh}
.top{position:sticky;top:0;z-index:50;height:var(--top-h);display:flex;align-items:center;gap:12px;padding:0 20px;
  background:color-mix(in srgb,var(--bg) 82%,transparent);backdrop-filter:blur(14px) saturate(150%);-webkit-backdrop-filter:blur(14px) saturate(150%);border-bottom:1px solid var(--line)}
.top .menu-btn{display:none}
.crumbs{display:flex;align-items:center;gap:8px;color:var(--muted);font-size:12.5px;min-width:0;white-space:nowrap}
.crumbs i{font-style:normal;color:var(--faint)}
.crumbs b{color:var(--text);font-weight:650;overflow:hidden;text-overflow:ellipsis}
.top-r{margin-left:auto;display:flex;align-items:center;gap:8px}
.search{display:flex;align-items:center;gap:9px;height:32px;min-width:250px;padding:0 6px 0 11px;border-radius:9px;border:1px solid var(--line);background:var(--surface);color:var(--faint);font-size:12.5px;cursor:pointer;transition:.15s}
.search:hover{border-color:var(--line2);color:var(--muted)}
.search span{flex:1;text-align:left}
kbd{font-family:var(--sans);font-size:10.5px;font-weight:650;color:var(--muted);padding:3px 7px;border-radius:6px;background:var(--raised);border:1px solid var(--line2)}
.pill{display:inline-flex;align-items:center;gap:8px;height:32px;padding:0 12px;border-radius:99px;border:1px solid var(--line);background:var(--surface);font-size:12px;font-weight:600;color:var(--text);white-space:nowrap}
.pill>i{width:7px;height:7px;border-radius:50%;background:var(--ok);box-shadow:0 0 0 0 var(--ok)}
.pill.is-live>i{animation:beat 2.2s ease-out infinite}
.pill.is-bad>i{background:var(--bad);animation:none}
.pill.is-idle>i{background:var(--faint);animation:none}
@keyframes beat{0%{box-shadow:0 0 0 0 color-mix(in srgb,var(--ok) 55%,transparent)}70%{box-shadow:0 0 0 7px transparent}100%{box-shadow:0 0 0 0 transparent}}
.pill-brand{color:var(--muted)}
.pill-brand b{color:var(--text);font-weight:700}
.pill-brand .sep{width:3px;height:3px;border-radius:50%;background:var(--faint);box-shadow:none;animation:none}
.top-progress{position:absolute;left:0;bottom:-1px;height:2px;width:0;background:var(--acc);transition:width .3s linear;box-shadow:0 0 10px var(--acc)}
.icon-btn{width:32px;height:32px;border-radius:9px;display:inline-grid;place-items:center;border:1px solid var(--line);background:var(--surface);color:var(--muted);cursor:pointer;transition:.15s;flex:none}
.icon-btn:hover{color:var(--text);border-color:var(--line2)}

/* ---------- page ---------- */
.page{max-width:1280px;margin:0 auto;padding:30px 28px 56px}
section,article{scroll-margin-top:calc(var(--top-h) + 16px)}
.health{display:flex;align-items:center;gap:16px;margin-bottom:20px;--st:var(--ok)}
.health.is-warn{--st:var(--warn)}.health.is-bad{--st:var(--bad)}.health.is-start{--st:var(--faint)}
.ring{width:44px;height:44px;border-radius:50%;display:grid;place-items:center;flex:none;background:color-mix(in srgb,var(--st) 14%,transparent);box-shadow:0 0 0 1px color-mix(in srgb,var(--st) 45%,transparent),0 0 28px -6px var(--st)}
.ring i{width:20px;height:20px;border-radius:50%;background:var(--st);box-shadow:inset 0 0 0 4px rgba(0,0,0,.22)}
.health.is-start .ring i{animation:blink 1.2s ease-in-out infinite}
@keyframes blink{50%{opacity:.35}}
.health-t h1{font-size:21px;font-weight:700}
.health-t p{color:var(--muted);font-size:12.5px;margin-top:3px}
.health .btn{margin-left:auto}

.btn{display:inline-flex;align-items:center;justify-content:center;gap:7px;height:34px;padding:0 13px;border-radius:9px;font-size:12.5px;font-weight:650;cursor:pointer;border:1px solid transparent;transition:.15s;white-space:nowrap}
.btn:active{transform:scale(.97)}
.btn:disabled{opacity:.4;cursor:not-allowed}
.btn .ic{width:15px;height:15px}
.btn-sm{height:30px;padding:0 10px;font-size:12px}
.btn-solid{background:var(--acc);color:var(--acc-ink)}
.btn-solid:hover{filter:brightness(1.08)}
.btn-line{background:var(--surface2);color:var(--text);border-color:var(--line2)}
.btn-line:hover{border-color:var(--acc-line);background:var(--raised)}
.btn-ghost{background:transparent;color:var(--muted);border-color:transparent}
.btn-ghost:hover{color:var(--text);background:var(--surface2)}
.btn.is-done{background:var(--ok)!important;color:#02130f!important;border-color:transparent!important}

.card{background:var(--surface);border:1px solid var(--line);border-radius:var(--r);padding:var(--pad);position:relative}
.card-h{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;margin-bottom:14px;min-height:22px}
.card-h h2{font-size:13px;font-weight:700;display:flex;align-items:center;gap:9px;letter-spacing:-.01em}
.card-h h2 .ic{color:var(--muted);width:15px;height:15px}
.card-h .note{color:var(--faint);font-size:12px;white-space:nowrap}
.card-h .grow{margin-left:auto;display:flex;gap:10px;align-items:center}
.lbl{font-size:10.5px;letter-spacing:.09em;text-transform:uppercase;color:var(--faint);font-weight:700}

/* ---------- tiles ---------- */
.tiles{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:var(--gap);margin-bottom:var(--gap)}
.tile{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:12px 14px 16px;position:relative;overflow:hidden;min-height:108px;transition:border-color .2s}
.tile:hover{border-color:var(--line2)}
.tile-h{display:flex;align-items:center;justify-content:space-between;margin-bottom:8px}
.tile-ic{width:22px;height:22px;border-radius:6px;display:grid;place-items:center;background:var(--surface2);color:var(--faint);border:1px solid var(--line)}
.tile-ic .ic{width:12px;height:12px}
.tile-v{font-size:16px;font-weight:700;letter-spacing:-.02em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tile-v small{font-size:11.5px;color:var(--muted);font-weight:600;margin-left:3px}
.tile-s{font-size:11.5px;color:var(--muted);margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tile-bar{position:absolute;left:0;right:0;bottom:0;height:3px;display:flex;gap:2px;background:var(--line)}
.tile-bar i{display:block;height:100%;flex:1;background:var(--ok);transition:flex .6s,background .3s}
.tile-spark{position:absolute;left:0;right:0;bottom:0;width:100%;height:30px;display:block}
.ts-line{fill:none;stroke:var(--acc);stroke-width:1.5;stroke-linejoin:round;stroke-linecap:round;vector-effect:non-scaling-stroke}
.ts-fill{fill:color-mix(in srgb,var(--acc) 16%,transparent);stroke:none}

/* ---------- path ---------- */
.path-card{margin-bottom:var(--gap)}
.path{position:relative;display:grid;grid-template-columns:minmax(185px,1.05fr) minmax(210px,1.15fr) minmax(190px,1fr) minmax(150px,.85fr);column-gap:clamp(34px,7vw,110px);align-items:center;padding:30px 10px 26px}
.path-col{display:flex;flex-direction:column;gap:14px;justify-content:center;position:relative;z-index:1}
.path-svg{position:absolute;left:0;top:0;pointer-events:none;overflow:visible;z-index:0}
.edge-base{fill:none;stroke:var(--line2);stroke-width:1.3}
.edge-flow{fill:none;stroke-width:1.6;stroke-dasharray:2 8;stroke-linecap:round;opacity:.85;animation:dash 1.2s linear infinite}
@keyframes dash{to{stroke-dashoffset:-20}}
.edge-lbl{position:absolute;z-index:2;transform:translate(-50%,-135%);font-size:11.5px;font-weight:700;font-family:var(--mono);color:var(--text);white-space:nowrap;pointer-events:none}
.edge-lbl small{color:var(--faint);font-family:var(--sans);font-weight:600;margin-left:3px}
.pnode{background:var(--surface2);border:1px solid var(--line);border-radius:10px;padding:10px 13px;display:flex;gap:11px;align-items:center;min-width:0;transition:border-color .2s,transform .2s}
.pnode:hover{border-color:var(--line2)}
.pnode .pn-ic{width:30px;height:30px;border-radius:8px;display:grid;place-items:center;flex:none;background:var(--raised);color:var(--muted);border:1px solid var(--line)}
.pnode .pn-ic .ic{width:16px;height:16px}
.pn-t{min-width:0}
.pn-t .lbl{display:block;margin-bottom:1px}
.pn-t b{display:block;font-size:13px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pn-t em{display:block;font-style:normal;font-size:11.5px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pnode-main{border-color:var(--acc-line);background:linear-gradient(180deg,var(--acc-soft),transparent 80%),var(--surface2)}
.pnode-main .pn-ic{background:var(--acc);color:var(--acc-ink);border-color:transparent}
.pnode[data-accent=hy2]{border-left:3px solid var(--hy2)}
.pnode[data-accent=vless]{border-left:3px solid var(--vless)}
.pnode[data-accent]{cursor:pointer}
.pnode[data-accent]:hover{transform:translateX(2px)}
.pnode.is-hot{border-color:var(--acc)}

/* ---------- row3 ---------- */
.row3{display:grid;grid-template-columns:minmax(0,1.3fr) repeat(2,minmax(0,1fr));gap:var(--gap);margin-bottom:var(--gap);align-items:stretch}
.row3.n1{grid-template-columns:minmax(0,1.3fr) minmax(0,1fr)}
.row3.n0{grid-template-columns:1fr}
.legend{display:flex;gap:14px;font-size:11.5px;color:var(--muted)}
.legend span{display:inline-flex;align-items:center;gap:6px}
.legend span::before{content:"";width:12px;height:3px;border-radius:2px;background:var(--lg)}
.trow{display:grid;grid-template-columns:176px minmax(0,1fr);gap:14px;padding:12px 0;border-top:1px solid var(--line);align-items:center}
.trow:first-of-type{border-top:0;padding-top:0}
.trow-t{font-size:12px;font-weight:650;color:var(--text)}
.trow-t em{font-style:normal;color:var(--faint);font-weight:500;margin-left:4px}
.trow-v{display:flex;align-items:baseline;gap:7px;margin:5px 0 3px}
.trow-v i{width:12px;height:3px;border-radius:2px;background:var(--lg);align-self:center}
.trow-v b{font-size:20px;font-weight:700;letter-spacing:-.03em;font-family:var(--mono)}
.trow-v small{color:var(--muted);font-size:12px;font-weight:600}
.trow-s{font-size:11px;color:var(--faint);display:flex;flex-wrap:wrap;gap:2px 10px}
.trow-s b{color:var(--muted);font-family:var(--mono);font-weight:600}
.chart{position:relative;height:92px;border-bottom:1px solid var(--line2);background:linear-gradient(var(--line) 1px,transparent 1px) 0 0/100% 33.3%}
.chart svg{position:absolute;inset:0;width:100%;height:100%;display:block;overflow:visible}
.ch-line{fill:none;stroke:var(--lg);stroke-width:1.8;stroke-linejoin:round;stroke-linecap:round;vector-effect:non-scaling-stroke}
.ch-area{fill:color-mix(in srgb,var(--lg) 15%,transparent);stroke:none}
.ch-nodata{position:absolute;top:0;bottom:0;right:0;display:grid;place-items:center;font-size:11px;color:var(--faint);border-left:1px dashed var(--line2);background:repeating-linear-gradient(135deg,var(--line) 0 1px,transparent 1px 7px)}
.ch-max{position:absolute;right:2px;top:-17px;font-size:10.5px;color:var(--faint);font-family:var(--mono)}
.ch-dot{position:absolute;width:8px;height:8px;margin:-4px 0 0 -4px;border-radius:50%;background:var(--lg);box-shadow:0 0 0 3px color-mix(in srgb,var(--lg) 25%,transparent);display:none}
.tel-facts{display:flex;gap:6px 18px;flex-wrap:wrap;margin-top:6px;padding-top:12px;border-top:1px solid var(--line);font-size:11.5px;color:var(--faint)}
.tel-facts b{color:var(--text);font-family:var(--mono);font-weight:600;margin-left:4px}

.pcard{--pc:var(--hy2);border-top:2px solid var(--pc);display:flex;flex-direction:column;gap:14px;transition:border-color .2s,box-shadow .2s}
.pcard[data-accent=vless]{--pc:var(--vless)}
.pcard.is-hot{box-shadow:0 0 0 1px var(--pc),var(--shadow)}
.pc-h{display:flex;align-items:center;gap:10px}
.badge{padding:2px 7px;border-radius:5px;font-size:11px;font-weight:700;background:color-mix(in srgb,var(--pc) 16%,transparent);color:var(--pc);letter-spacing:.02em}
.pc-h h3{font-size:14px;font-weight:700}
.pc-up{margin-left:auto;display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600;color:var(--ok)}
.pc-up i{width:6px;height:6px;border-radius:50%;background:currentColor}
.pc-up.is-bad{color:var(--bad)}
.pc-big{display:flex;align-items:baseline;gap:9px}
.pc-big b{font-size:26px;font-weight:700;letter-spacing:-.03em}
.pc-big span{color:var(--muted);font-size:12.5px}
.stack{display:flex;flex-wrap:wrap;gap:4px;align-items:center}
.stack em{font-style:normal;font-size:11px;font-weight:650;color:var(--muted);padding:3px 8px;border-radius:6px;background:var(--surface2);border:1px solid var(--line)}
.stack em:first-child{color:var(--pc);border-color:color-mix(in srgb,var(--pc) 40%,transparent)}
.stack i{font-style:normal;color:var(--faint);font-size:11px}
.pc-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px 14px}
.pc-grid div{min-width:0}
.pc-grid b{display:block;font-size:13px;font-weight:650;margin-top:2px;font-family:var(--mono);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pc-uri{display:flex;align-items:center;gap:8px;background:var(--bg);border:1px solid var(--line);border-radius:9px;padding:6px 6px 6px 11px;margin-top:auto}
html[data-theme=light] .pc-uri{background:var(--surface2)}
.pc-uri code{flex:1;min-width:0;font-size:11.5px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pc-uri code.is-hidden{filter:blur(3.5px);user-select:none}
.pc-act{display:grid;grid-template-columns:1fr 1fr;gap:7px}
.pc-act .btn-solid{grid-column:1/-1}
.empty{grid-column:1/-1;text-align:center;padding:40px;color:var(--faint);border:1px dashed var(--line2);border-radius:var(--r)}

/* ---------- subscription ---------- */
.sub{margin-bottom:var(--gap)}
.sub-grid{display:grid;grid-template-columns:minmax(0,1fr) 168px;gap:22px;align-items:start}
.url-box{display:flex;align-items:center;gap:8px;background:var(--bg);border:1px solid var(--line);border-radius:9px;padding:7px 7px 7px 13px;margin:8px 0 12px}
html[data-theme=light] .url-box{background:var(--surface2)}
.url-box code{flex:1;min-width:0;font-size:12.5px;word-break:break-all;line-height:1.55}
.sub-act{display:flex;gap:8px;flex-wrap:wrap}
.chips{display:flex;gap:6px;flex-wrap:wrap;margin-top:14px}
.chip{font-size:11px;font-weight:600;padding:3px 9px;border-radius:99px;background:var(--surface2);border:1px solid var(--line);color:var(--muted)}
.chip b{color:var(--text);font-family:var(--mono);font-weight:600}
.qr-mini{background:#fff;border-radius:11px;padding:9px;cursor:pointer;border:1px solid var(--line2);transition:.15s;display:grid;place-items:center;aspect-ratio:1}
.qr-mini:hover{border-color:var(--acc)}
.qr-mini svg{display:block;width:100%;height:auto}
.qr-cap{text-align:center;font-size:11px;color:var(--faint);margin-top:7px}

/* ---------- config ---------- */
.tabs{display:inline-flex;gap:3px;background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:3px}
html[data-theme=light] .tabs{background:var(--surface2)}
.tabs button{height:28px;padding:0 13px;border:0;border-radius:7px;background:transparent;color:var(--muted);font-size:12.5px;font-weight:650;cursor:pointer;display:inline-flex;align-items:center;gap:7px;transition:.15s}
.tabs button::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--tc)}
.tabs button[data-tab=hy2]{--tc:var(--hy2)}.tabs button[data-tab=vless]{--tc:var(--vless)}
.tabs button:hover{color:var(--text)}
.tabs button.is-on{background:var(--raised);color:var(--text);box-shadow:0 0 0 1px var(--line2)}
.cfg{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,1fr);gap:20px;align-items:start}
.ftable{border:1px solid var(--line);border-radius:10px;overflow:hidden}
.fr{display:grid;grid-template-columns:128px minmax(0,1fr) 30px;gap:8px;align-items:center;padding:8px 10px 8px 13px;border-top:1px solid var(--line);transition:background .12s}
.fr:first-child{border-top:0}
.fr:hover{background:var(--surface2)}
.fr-k{font-size:12px;color:var(--muted);font-weight:600}
.fr-v{font-family:var(--mono);font-size:12px;word-break:break-all}
.fr-v.is-hidden{filter:blur(4px);user-select:none}
.mini{width:26px;height:26px;border-radius:7px;display:inline-grid;place-items:center;border:1px solid transparent;background:transparent;color:var(--faint);cursor:pointer;transition:.15s}
.mini:hover{color:var(--text);background:var(--raised);border-color:var(--line2)}
.mini .ic{width:14px;height:14px}
.well{background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:12px}
html[data-theme=light] .well{background:var(--surface2)}
.well+.well{margin-top:12px}
.well-h{display:flex;align-items:center;gap:6px;margin-bottom:8px}
.well-h .grow{margin-left:auto;display:flex;gap:2px}
.well code{display:block;font-size:11.5px;line-height:1.65;word-break:break-all;color:var(--text);max-height:7.4em;overflow:auto}
.well code.is-hidden{filter:blur(4px);user-select:none}
.well code.dim{color:var(--muted)}

.foot{display:flex;gap:8px 14px;flex-wrap:wrap;justify-content:center;margin-top:30px;padding-top:18px;border-top:1px solid var(--line);font-size:11.5px;color:var(--faint);font-family:var(--mono)}
.foot i{opacity:.4;font-style:normal}

/* ---------- overlays ---------- */
.scrim{position:fixed;inset:0;z-index:80;background:rgba(2,2,6,.66);backdrop-filter:blur(5px);-webkit-backdrop-filter:blur(5px);animation:fade .18s}
.modal{position:fixed;inset:0;z-index:90;display:grid;place-items:center;padding:18px;overflow:auto}
.modal.top{place-items:start center;padding-top:12vh}
.mcard{width:min(480px,100%);background:var(--surface);border:1px solid var(--line2);border-radius:16px;padding:18px;box-shadow:0 40px 90px -30px rgba(0,0,0,.85);animation:pop .22s cubic-bezier(.2,.9,.25,1)}
@keyframes pop{from{opacity:0;transform:translateY(12px) scale(.97)}to{opacity:1;transform:none}}
.mcard header{display:flex;align-items:center;justify-content:space-between;margin-bottom:14px}
.mcard h3{font-size:14px;font-weight:700}
.qr-stage{display:grid;place-items:center;background:#fff;border-radius:12px;padding:16px;min-height:200px}
#qrBox svg{display:block;max-width:100%;height:auto}
.qr-err{color:#111;font-size:13px;text-align:center;padding:20px}
.qr-sub{text-align:center;font-size:12px;color:var(--faint);margin:11px 0 14px;word-break:break-all}
.qr-ctl{display:flex;gap:14px;flex-wrap:wrap;justify-content:space-between;margin-bottom:14px}
.m-act{display:flex;gap:8px;flex-wrap:wrap}
.m-act .btn{flex:1;min-width:100px}
.field{display:flex;flex-direction:column;gap:6px}
.seg{display:inline-flex;background:var(--bg);border:1px solid var(--line);border-radius:9px;padding:3px;gap:2px}
html[data-theme=light] .seg{background:var(--surface2)}
.seg button{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 11px;border:0;border-radius:6px;background:transparent;color:var(--muted);font-size:12px;font-weight:650;cursor:pointer;transition:.15s}
.seg button .ic{width:13px;height:13px}
.seg button:hover{color:var(--text)}
.seg button.is-on{background:var(--acc);color:var(--acc-ink)}
.select{position:relative;display:inline-flex;align-items:center}
.select select{appearance:none;-webkit-appearance:none;height:32px;padding:0 30px 0 11px;border-radius:9px;border:1px solid var(--line2);background:var(--bg);color:var(--text);font-size:12.5px;font-weight:600;cursor:pointer;font-family:inherit;min-width:110px}
.select select option{background:var(--surface);color:var(--text)}
.select .ic{position:absolute;right:9px;width:13px;height:13px;color:var(--faint);pointer-events:none}

.pal-card{width:min(560px,100%);background:var(--surface);border:1px solid var(--line2);border-radius:14px;box-shadow:0 40px 90px -30px rgba(0,0,0,.85);overflow:hidden;animation:pop .2s cubic-bezier(.2,.9,.25,1)}
.pal-in{display:flex;align-items:center;gap:10px;padding:0 14px;height:48px;border-bottom:1px solid var(--line);color:var(--faint)}
.pal-in input{flex:1;background:none;border:0;outline:0;color:var(--text);font-size:14px;font-family:inherit}
.pal-list{padding:6px;max-height:min(52vh,380px);overflow:auto}
.pal-i{display:flex;align-items:center;gap:11px;height:38px;padding:0 11px;border-radius:8px;cursor:pointer;color:var(--muted);font-size:13px;font-weight:550}
.pal-i .ic{width:16px;height:16px}
.pal-i em{margin-left:auto;font-style:normal;font-size:11px;color:var(--faint)}
.pal-i.is-sel{background:var(--acc-soft);color:var(--text)}
.pal-i.is-sel .ic{color:var(--acc-fg)}
.pal-empty{padding:26px;text-align:center;color:var(--faint);font-size:12.5px}

.drawer{position:fixed;top:0;right:0;bottom:0;width:min(340px,100%);z-index:95;background:var(--surface);border-left:1px solid var(--line2);display:flex;flex-direction:column;transform:translateX(102%);visibility:hidden;transition:transform .28s cubic-bezier(.2,.8,.2,1),visibility 0s .28s;box-shadow:-30px 0 70px -30px rgba(0,0,0,.7)}
.drawer.is-open{transform:none;visibility:visible;transition:transform .28s cubic-bezier(.2,.8,.2,1)}
.drawer header{display:flex;align-items:center;justify-content:space-between;height:var(--top-h);padding:0 14px 0 18px;border-bottom:1px solid var(--line)}
.drawer h3{font-size:14px;font-weight:700}
.dr-body{padding:16px 18px 24px;overflow:auto;display:flex;flex-direction:column;gap:18px;flex:1}
.dr-sec{display:flex;flex-direction:column;gap:12px}
.dr-sec>.lbl{padding-bottom:6px;border-bottom:1px solid var(--line)}
.dr-row{display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:12.5px;font-weight:600}
.swatches{display:flex;gap:8px}
.sw{width:26px;height:26px;border-radius:50%;border:2px solid transparent;cursor:pointer;background:var(--c);box-shadow:inset 0 0 0 2px var(--surface);transition:.15s;padding:0}
.sw.is-on{border-color:var(--c);box-shadow:inset 0 0 0 3px var(--surface)}
.switch{display:inline-flex;align-items:center;width:38px;height:22px;border-radius:99px;border:1px solid var(--line2);background:var(--bg);cursor:pointer;position:relative;transition:.2s;padding:0;flex:none}
.switch::after{content:"";position:absolute;top:3px;left:3px;width:14px;height:14px;border-radius:50%;background:var(--faint);transition:.22s cubic-bezier(.3,1.4,.5,1)}
.switch.is-on{background:var(--acc-soft);border-color:var(--acc-line)}
.switch.is-on::after{left:19px;background:var(--acc)}

.toast{position:fixed;left:50%;bottom:calc(22px + env(safe-area-inset-bottom,0px));z-index:120;transform:translate(-50%,160%);display:flex;align-items:center;gap:9px;padding:10px 16px;border-radius:10px;background:var(--raised);border:1px solid var(--line2);font-size:12.5px;font-weight:600;box-shadow:0 20px 50px -18px rgba(0,0,0,.8);opacity:0;transition:transform .28s cubic-bezier(.2,.9,.25,1),opacity .28s;pointer-events:none;max-width:90vw}
.toast .ic{color:var(--ok)}
.toast.is-on{transform:translate(-50%,0);opacity:1}
.toast.is-bad .ic{color:var(--bad)}

@keyframes rise{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
.tile,.card,.health{animation:rise .5s cubic-bezier(.2,.8,.2,1) both}
.tile:nth-child(2){animation-delay:.04s}.tile:nth-child(3){animation-delay:.08s}.tile:nth-child(4){animation-delay:.12s}.tile:nth-child(5){animation-delay:.16s}.tile:nth-child(6){animation-delay:.2s}

/* ---------- responsive ---------- */
@media (max-width:1180px){
  .tiles{grid-template-columns:repeat(3,minmax(0,1fr))}
  .row3,.row3.n1{grid-template-columns:1fr 1fr}
  .row3 .tel{grid-column:1/-1}
  .row3.n1 .pcard{grid-column:1/-1}
  .cfg{grid-template-columns:1fr}
}
@media (max-width:900px){
  .side{transform:translateX(-102%);box-shadow:30px 0 70px -30px rgba(0,0,0,.8)}
  body.nav-open .side{transform:none}
  .main{margin-left:0}
  .top .menu-btn{display:inline-grid}
  .search{min-width:0;width:32px;padding:0;justify-content:center}
  .search span,.search kbd{display:none}
  .pill-brand{display:none}
  .page{padding:22px 16px 48px}
}
@media (max-width:780px){
  .path{grid-template-columns:1fr;row-gap:26px;padding:12px 4px}
  .path-svg,.edge-lbl{display:none}
  .path-col{position:relative}
  .path-col:not(:last-child)::after{content:"";position:absolute;left:28px;bottom:-20px;width:7px;height:7px;border-right:2px solid var(--line2);border-bottom:2px solid var(--line2);transform:rotate(45deg)}
  .sub-grid{grid-template-columns:1fr}
  .qr-wrap{max-width:168px}
  .row3,.row3.n1{grid-template-columns:1fr}
  .trow{grid-template-columns:1fr;gap:8px}
}
@media (max-width:560px){
  .tel .card-h .note{display:none}
  .tiles{grid-template-columns:repeat(2,minmax(0,1fr))}
  .health{flex-wrap:wrap}
  .health .btn{margin-left:0}
  .health-t h1{font-size:18px}
  .pc-grid{grid-template-columns:1fr 1fr}
  .fr{grid-template-columns:96px minmax(0,1fr) 28px}
  .top{padding:0 12px}
  .crumbs span,.crumbs i{display:none}
  .mcard{padding:14px}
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
const D=window.__PANEL__||{protocols:[],t:{}};
const T=D.t||{};
const root=document.documentElement;
const $=(s,c)=>(c||document).querySelector(s);
const $$=(s,c)=>Array.from((c||document).querySelectorAll(s));
const esc=s=>String(s==null?'':s).replace(/[&<>"']/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
const tr=(k,v)=>{let s=T[k];if(s===undefined)s=k;if(typeof s!=='string')return s;return v?s.replace(/\\{(\\w+)\\}/g,(m,n)=>v[n]!==undefined?v[n]:m):s;};
const ic=(n,c)=>'<svg class="ic'+(c?' '+c:'')+'" aria-hidden="true"><use href="#i-'+n+'"/></svg>';
const setText=(sel,v)=>{const el=$(sel);if(el&&el.textContent!==String(v))el.textContent=v;};
const proto=id=>D.protocols.find(p=>p.id===id)||null;
const fld=(p,id)=>{const f=p.fields.find(x=>x.id===id);return f?f.v:'';};
const MASK='••••••••••••';
const N=48;

/* ============================ preferences ============================ */
const PREF_KEY='xraySing.prefs.v4';
const DEFAULTS={theme:'dark',accent:'lime',density:'cozy',secrets:true,motion:true,probe:true,interval:10000};
let prefs=Object.assign({},DEFAULTS);
try{const sv=JSON.parse(localStorage.getItem(PREF_KEY)||'{}');for(const k in sv){if(k in DEFAULTS&&typeof sv[k]===typeof DEFAULTS[k])prefs[k]=sv[k];}}catch(e){}
const persist=()=>{try{localStorage.setItem(PREF_KEY,JSON.stringify(prefs));}catch(e){}};
const mq=window.matchMedia?window.matchMedia('(prefers-color-scheme: light)'):null;

function applyPrefs(){
  const th=prefs.theme==='system'?(mq&&mq.matches?'light':'dark'):prefs.theme;
  root.setAttribute('data-theme',th);
  root.setAttribute('data-accent',prefs.accent);
  root.setAttribute('data-density',prefs.density);
  root.setAttribute('data-motion',prefs.motion?'on':'off');
  const meta=$('meta[name=theme-color]');if(meta)meta.setAttribute('content',th==='light'?'#f3f3f6':'#09090b');
  $$('[data-pref]').forEach(b=>b.classList.toggle('is-on',String(prefs[b.getAttribute('data-pref')])===b.getAttribute('data-val')));
  $$('[data-toggle]').forEach(b=>{const on=!!prefs[b.getAttribute('data-toggle')];b.classList.toggle('is-on',on);b.setAttribute('aria-checked',String(on));});
  const iv=$('#intervalSel');if(iv)iv.value=String(prefs.interval);
}
if(mq&&mq.addEventListener)mq.addEventListener('change',()=>{if(prefs.theme==='system')applyPrefs();});

/* ============================ state & helpers ============================ */
const st={lat:[],jit:[],total:0,miss:0,ok:null,core:D.core||'running',uptime:0,lastTime:'',probing:false};
const push=(a,v)=>{a.push(v);if(a.length>N)a.shift();};
function stats(a){
  const v=a.filter(x=>x!==null);
  if(!v.length)return {n:0,cur:0,avg:0,max:0,min:0};
  let sum=0,max=-1,min=1e9;
  v.forEach(x=>{sum+=x;if(x>max)max=x;if(x<min)min=x;});
  return {n:v.length,cur:v[v.length-1],avg:Math.round(sum/v.length),max:Math.round(max),min:Math.round(min)};
}
const lossPct=()=>st.total?Math.round(st.miss*100/st.total):0;
function fmtUp(s){
  s=Math.max(0,s|0);
  const d=Math.floor(s/86400),h=Math.floor(s%86400/3600),m=Math.floor(s%3600/60);
  if(d)return d+tr('uD')+' '+h+tr('uH');
  if(h)return h+tr('uH')+' '+m+tr('uM');
  return m+tr('uM')+' '+(s%60)+tr('uS');
}
function niceMax(v){const steps=[10,20,50,100,200,500,1000,2000,5000,10000];for(const s of steps)if(v<=s)return s;return Math.ceil(v/1000)*1000;}
function smooth(pts){
  let d='M'+pts[0][0].toFixed(1)+' '+pts[0][1].toFixed(1);
  for(let i=1;i<pts.length;i++){
    const a=pts[i-1],b=pts[i],cx=(a[0]+b[0])/2;
    d+=' C'+cx.toFixed(1)+' '+a[1].toFixed(1)+','+cx.toFixed(1)+' '+b[1].toFixed(1)+','+b[0].toFixed(1)+' '+b[1].toFixed(1);
  }
  return d;
}

/* ============================ tiles ============================ */
const TILES=[
  {id:'lat',icon:'activity',k:'tLatency',viz:'spark'},
  {id:'core',icon:'cpu',k:'tCore',viz:'bar'},
  {id:'proto',icon:'layers',k:'tProtocols',viz:'seg'},
  {id:'port',icon:'network',k:'tPort',viz:'seg'},
  {id:'tls',icon:'lock',k:'tTls',viz:'bar'},
  {id:'pay',icon:'box',k:'tPayload',viz:'seg'}
];
function buildTiles(){
  $('#tiles').innerHTML=TILES.map(x=>{
    let viz='';
    if(x.viz==='spark')viz='<svg class="tile-spark" viewBox="0 0 200 30" preserveAspectRatio="none" aria-hidden="true"><path class="ts-fill" id="tsFill"/><path class="ts-line" id="tsLine"/></svg>';
    else if(x.viz==='bar')viz='<div class="tile-bar"><i id="tb-'+x.id+'"></i></div>';
    else{
      let segs=D.protocols.map(p=>'<i style="flex:'+(x.id==='pay'?Math.max(1,(p.base64||'').length):1)+';background:var(--'+p.accent+')"></i>');
      if(!segs.length)segs=['<i style="background:var(--line2)"></i>'];
      viz='<div class="tile-bar">'+segs.join('')+'</div>';
    }
    return '<div class="tile" id="tile-'+x.id+'"><div class="tile-h"><span class="lbl">'+esc(tr(x.k))+'</span><span class="tile-ic">'+ic(x.icon)+'</span></div><div class="tile-v" id="tv-'+x.id+'">—</div><div class="tile-s" id="ts-'+x.id+'"></div>'+viz+'</div>';
  }).join('');
}
function drawSpark(){
  const f=$('#tsFill'),l=$('#tsLine');if(!f||!l)return;
  const vals=st.lat.slice(-24);const nums=vals.filter(v=>v!==null);
  if(nums.length<2){f.setAttribute('d','');l.setAttribute('d','');return;}
  const max=Math.max.apply(null,nums),min=Math.min.apply(null,nums),span=Math.max(max-min,6);
  const step=200/Math.max(1,vals.length-1);
  const pts=[];vals.forEach((v,i)=>{if(v!==null)pts.push([i*step,26-(24*(v-min)/span)]);});
  const d=smooth(pts);
  l.setAttribute('d',d);
  f.setAttribute('d',d+' L'+pts[pts.length-1][0].toFixed(1)+' 30 L'+pts[0][0].toFixed(1)+' 30 Z');
}
function updateTiles(){
  const s=stats(st.lat);
  const set=(id,html)=>{const el=$('#tv-'+id);if(el)el.innerHTML=html;};
  set('lat',s.n?esc(s.cur)+'<small>ms</small>':'—');
  setText('#ts-lat',s.n?tr('avg')+' '+s.avg+' ms · '+tr('loss')+' '+lossPct()+'%':tr('collecting'));
  const run=st.ok!==false&&st.core==='running';
  set('core',esc(run?tr('running'):tr('stopped')));
  setText('#ts-core','v'+D.version+(st.uptime?' · '+tr('upFor',{t:fmtUp(st.uptime)}):''));
  const cb=$('#tb-core');if(cb)cb.style.background=run?'var(--ok)':'var(--bad)';
  set('proto',esc(tr('activeN',{n:D.protocols.length})));
  setText('#ts-proto',D.protocols.map(p=>p.name).join(' · ')||'—');
  set('port',esc(D.port));
  setText('#ts-port',tr('shared'));
  set('tls',esc(D.tlsTrusted?tr('trusted'):tr('selfSigned')));
  setText('#ts-tls',D.tlsTrusted?tr('verifyOn'):tr('allowInsecure'));
  const tb=$('#tb-tls');if(tb)tb.style.background=D.tlsTrusted?'var(--ok)':'var(--warn)';
  set('pay',esc(D.payloadBytes)+'<small>B</small>');
  setText('#ts-pay',tr('payloadSub',{n:D.protocols.length}));
  drawSpark();
}

/* ============================ health & status ============================ */
function updateHealth(){
  let s='start';
  if(st.ok===false)s='bad';else if(st.ok===true)s=(st.core==='running')?'ok':'warn';
  const h=$('#health');if(h)h.className='health is-'+s;
  setText('#hTitle',tr({start:'hStart',ok:'hOk',warn:'hWarn',bad:'hBad'}[s]));
  setText('#hSub',tr('hSub',{brand:D.brand,host:D.host,n:D.protocols.length}));
  const p=$('#statusPill');
  if(p)p.className='pill '+(!prefs.probe?'is-idle':(st.ok===false?'is-bad':'is-live'));
  setText('#statusText',st.probing?tr('stRefresh'):!prefs.probe?tr('stPaused'):st.ok===false?tr('stOffline'):st.ok===null?tr('stStart'):tr('stLive'));
  $$('.pc-up').forEach(el=>{
    el.classList.toggle('is-bad',st.ok===false||st.core!=='running');
    const sp=el.querySelector('span');if(sp)sp.textContent=tr((st.ok===false||st.core!=='running')?'down':'up');
  });
}

/* ============================ network path ============================ */
function renderPath(){
  const nodes=D.protocols.map(p=>{
    const sub=p.id==='hy2'?'salamander · '+fld(p,'sni'):tr('pathRelay',{p:D.localPort});
    return '<div class="pnode" id="pn-'+p.id+'" data-accent="'+p.accent+'" data-jump="'+p.id+'"><span class="pn-ic">'+ic(p.id==='hy2'?'rocket':'network')+'</span><div class="pn-t"><span class="lbl">'+esc(p.transport)+' · '+(p.id==='hy2'?'QUIC':'WS')+'</span><b>'+esc(p.name)+'</b><em>'+esc(sub)+'</em></div></div>';
  }).join('');
  $('#pathWrap').innerHTML=
    '<svg class="path-svg" id="pathSvg" aria-hidden="true"></svg><div class="edge-lbl" id="edgeLbl" hidden></div>'+
    '<div class="path-col"><div class="pnode" id="pn-client"><span class="pn-ic">'+ic('monitor')+'</span><div class="pn-t"><span class="lbl">'+esc(tr('pathClient'))+'</span><b>'+esc(tr('pathAnyApp'))+'</b><em>'+esc(tr('pathImport'))+'</em></div></div></div>'+
    '<div class="path-col"><div class="pnode pnode-main" id="pn-port"><span class="pn-ic">'+ic('shield')+'</span><div class="pn-t"><span class="lbl">'+esc(tr('pathThis'))+'</span><b>'+esc(D.brand)+'</b><em>'+esc(D.host)+':'+esc(D.port)+'</em><em id="pnUp"></em></div></div></div>'+
    '<div class="path-col">'+nodes+'</div>'+
    '<div class="path-col"><div class="pnode" id="pn-net"><span class="pn-ic">'+ic('globe')+'</span><div class="pn-t"><span class="lbl">'+esc(tr('pathOut'))+'</span><b>'+esc(tr('pathInternet'))+'</b><em>'+esc(tr('pathDirect'))+'</em></div></div></div>';
}
let edgeKey='';
function drawEdges(force){
  const wrap=$('#pathWrap'),svg=$('#pathSvg');if(!wrap||!svg)return;
  const w=wrap.clientWidth;
  const key=[w,wrap.clientHeight,st.ok,prefs.motion,D.protocols.length].join('|');
  if(!force&&key===edgeKey)return;
  edgeKey=key;
  if(w<780){svg.innerHTML='';const l=$('#edgeLbl');if(l)l.hidden=true;return;}
  const wr=wrap.getBoundingClientRect();
  svg.setAttribute('width',wr.width);svg.setAttribute('height',wr.height);svg.setAttribute('viewBox','0 0 '+wr.width+' '+wr.height);
  const pt=(el,side)=>{const r=el.getBoundingClientRect();return {x:(side==='r'?r.right:r.left)-wr.left,y:r.top+r.height/2-wr.top};};
  const edges=[['pn-client','pn-port','var(--acc)']];
  D.protocols.forEach(p=>{edges.push(['pn-port','pn-'+p.id,'var(--'+p.accent+')']);edges.push(['pn-'+p.id,'pn-net','var(--'+p.accent+')']);});
  let html='';
  edges.forEach((e,i)=>{
    const a=document.getElementById(e[0]),b=document.getElementById(e[1]);if(!a||!b)return;
    const A=pt(a,'r'),B=pt(b,'l'),cx=(A.x+B.x)/2;
    const d='M'+A.x.toFixed(1)+' '+A.y.toFixed(1)+' C'+cx.toFixed(1)+' '+A.y.toFixed(1)+','+cx.toFixed(1)+' '+B.y.toFixed(1)+','+B.x.toFixed(1)+' '+B.y.toFixed(1);
    html+='<path class="edge-base" d="'+d+'"/><path class="edge-flow" d="'+d+'" style="stroke:'+e[2]+(st.ok===false?';opacity:.2':'')+'"/>';
    if(prefs.motion&&st.ok!==false)html+='<circle r="2.8" style="fill:'+e[2]+'"><animateMotion dur="'+(2.4+i*.35).toFixed(2)+'s" begin="'+(i*.45).toFixed(2)+'s" repeatCount="indefinite" path="'+d+'"/></circle>';
    if(i===0){const l=$('#edgeLbl');if(l){l.style.left=((A.x+B.x)/2)+'px';l.style.top=A.y+'px';l.hidden=false;}}
  });
  svg.innerHTML=html;
}
function updatePath(){
  const s=stats(st.lat),l=$('#edgeLbl');
  if(l)l.innerHTML=s.n?esc(s.cur)+'<small>ms</small>':'';
  setText('#pnUp',st.uptime?tr('upFor',{t:fmtUp(st.uptime)}):'');
  drawEdges(false);
}

/* ============================ telemetry ============================ */
function buildTel(){
  const row=(id,lg,title,sub,extra)=>
   '<div class="trow" style="--lg:'+lg+'"><div><div class="trow-t">'+esc(title)+'<em>'+esc(sub)+'</em></div>'+
   '<div class="trow-v"><i></i><b id="tv'+id+'">—</b><small>ms</small></div>'+
   '<div class="trow-s"><span>'+esc(tr('avg'))+' <b id="ta'+id+'">—</b></span><span>'+esc(tr('peak'))+' <b id="tp'+id+'">—</b></span>'+extra+'</div></div>'+
   '<div class="chart" id="ch'+id+'"><svg viewBox="0 0 600 100" preserveAspectRatio="none" aria-hidden="true"></svg><div class="ch-nodata">'+esc(tr('noData'))+'</div><span class="ch-max"></span><span class="ch-dot"></span></div></div>';
  $('#telBody').innerHTML=
    row('Lat','var(--acc)',tr('telRtt'),'/healthz','<span>'+esc(tr('loss'))+' <b id="tlLat">0%</b></span>')+
    row('Jit','#a78bfa',tr('telJit'),'Δ','')+
    '<div class="tel-facts"><span>'+esc(tr('uptime'))+'<b id="fUp">—</b></span><span>'+esc(tr('lastProbe'))+'<b id="fLast">—</b></span><span>'+esc(tr('samples'))+'<b id="fN">0</b></span></div>';
}
function drawChart(id,vals,hiMin){
  const el=$('#'+id);if(!el)return;
  const svg=el.querySelector('svg'),nd=el.querySelector('.ch-nodata'),mx=el.querySelector('.ch-max'),dot=el.querySelector('.ch-dot');
  const W=600,H=100,pad=8,n=vals.length,step=W/(N-1);
  const nums=vals.filter(v=>v!==null);
  const hi=niceMax(Math.max(hiMin,nums.length?Math.max.apply(null,nums)*1.25:0));
  mx.textContent=hi+' ms';
  const segs=[];let cur=[],last=null;
  vals.forEach((v,i)=>{
    if(v===null){if(cur.length)segs.push(cur);cur=[];return;}
    const p=[i*step,pad+(H-pad*2)*(1-Math.min(v,hi)/hi)];cur.push(p);last=p;
  });
  if(cur.length)segs.push(cur);
  let line='',area='';
  segs.forEach(s=>{
    if(s.length===1){line+='M'+s[0][0].toFixed(1)+' '+s[0][1].toFixed(1)+'h.01';return;}
    const d=smooth(s);line+=d;
    area+=d+' L'+s[s.length-1][0].toFixed(1)+' '+H+' L'+s[0][0].toFixed(1)+' '+H+' Z';
  });
  svg.innerHTML='<path class="ch-area" d="'+area+'"/><path class="ch-line" d="'+line+'"/>';
  if(n<N){nd.style.display='grid';nd.style.left=((n>0?(n-1)/(N-1):0)*100)+'%';}else nd.style.display='none';
  if(last){dot.style.display='block';dot.style.left=(last[0]/W*100)+'%';dot.style.top=(last[1]/H*100)+'%';}else dot.style.display='none';
}
function updateTel(){
  const s=stats(st.lat),j=stats(st.jit);
  setText('#tvLat',s.n?s.cur:'—');setText('#taLat',s.n?s.avg+' ms':'—');setText('#tpLat',s.n?s.max+' ms':'—');setText('#tlLat',lossPct()+'%');
  setText('#tvJit',j.n?j.cur:'—');setText('#taJit',j.n?j.avg+' ms':'—');setText('#tpJit',j.n?j.max+' ms':'—');
  setText('#fUp',st.uptime?fmtUp(st.uptime):'—');
  setText('#fLast',st.lastTime||tr(st.ok===false?'failed':'never'));
  setText('#fN',st.lat.length);
  setText('#telNote',tr('telCollecting',{n:st.lat.length}));
  drawChart('chLat',st.lat,20);
  drawChart('chJit',st.jit,10);
}

/* ============================ protocol cards ============================ */
const STACK={hy2:['UDP','QUIC','TLS 1.3','Salamander'],vless:['TCP','HTTP','WebSocket','VLESS']};
const STATS={hy2:['sni','obfs','alpn','bandwidth'],vless:['path','network','encryption','earlyData']};
function fieldDisp(p,id){
  const f=p.fields.find(x=>x.id===id);if(!f)return '';
  if(f.trans)return tr('valNone');
  if(f.unit)return f.v.replace(/\\s*Mbps$/,' '+tr('mbps'));
  return f.v;
}
function cardHtml(p){
  const stack=(STACK[p.id]||[]).map(x=>'<em>'+esc(x)+'</em>').join('<i>›</i>');
  const stats=(STATS[p.id]||[]).map(id=>'<div><span class="lbl">'+esc(tr('fld_'+id))+'</span><b title="'+esc(fieldDisp(p,id))+'">'+esc(fieldDisp(p,id))+'</b></div>').join('');
  return '<article class="card pcard" data-accent="'+p.accent+'" id="node-'+p.id+'">'+
    '<div class="pc-h"><span class="badge">'+esc(p.transport)+'</span><h3>'+esc(p.name)+'</h3><span class="pc-up"><i></i><span>'+esc(tr('up'))+'</span></span><button class="mini" type="button" data-goto="'+p.id+'" aria-label="'+esc(tr('btnDetails'))+'">'+ic('chevr')+'</button></div>'+
    '<div class="pc-big"><b>'+esc(D.port)+'</b><span>'+esc(tr(p.tagKey))+'</span></div>'+
    '<div class="stack">'+stack+'</div>'+
    '<div class="pc-grid">'+stats+'</div>'+
    '<div class="pc-uri"><code data-link="'+p.id+'"></code><button class="mini" type="button" data-copy-link="'+p.id+'" aria-label="'+esc(tr('copyField'))+'">'+ic('copy')+'</button></div>'+
    '<div class="pc-act"><button class="btn btn-solid" type="button" data-copy-link="'+p.id+'">'+ic('copy')+'<span>'+esc(tr('btnCopyLink'))+'</span></button>'+
    '<button class="btn btn-line" type="button" data-qr="'+p.id+'">'+ic('qr')+'<span>QR</span></button>'+
    '<button class="btn btn-line" type="button" data-goto="'+p.id+'">'+ic('sliders')+'<span>'+esc(tr('btnDetails'))+'</span></button></div></article>';
}
function renderCards(){
  const box=$('#nodeCards');
  box.innerHTML=D.protocols.length?D.protocols.map(cardHtml).join(''):'<div class="empty">'+esc(tr('emptyNodes'))+'</div>';
}

/* ============================ config ============================ */
let cfgTab=D.protocols[0]?D.protocols[0].id:'';
function renderConfig(){
  const box=$('#cfgBody'),tabs=$('#cfgTabs');
  if(!D.protocols.length){tabs.innerHTML='';box.innerHTML='<div class="empty">'+esc(tr('emptyNodes'))+'</div>';return;}
  const p=proto(cfgTab)||D.protocols[0];cfgTab=p.id;
  tabs.innerHTML=D.protocols.map(x=>'<button type="button" data-tab="'+x.id+'" class="'+(x.id===cfgTab?'is-on':'')+'">'+esc(x.name)+'</button>').join('');
  const rows=p.fields.map(f=>{
    const disp=fieldDisp(p,f.id);
    return '<div class="fr"><span class="fr-k">'+esc(tr('fld_'+f.id))+'</span><span class="fr-v"'+(f.secret?' data-secret="1" data-value="'+esc(f.v)+'"':'')+'>'+esc(disp)+'</span><button class="mini" type="button" data-copy-field="'+p.id+':'+f.id+'" aria-label="'+esc(tr('copyField'))+'">'+ic('copy')+'</button></div>';
  }).join('');
  box.innerHTML='<div class="cfg"><div class="ftable">'+rows+'</div><div>'+
    '<div class="well"><div class="well-h"><span class="lbl">'+esc(tr('connUri'))+'</span><span class="grow"><button class="mini" type="button" data-eye aria-label="'+esc(tr('toggleSecrets'))+'"></button><button class="mini" type="button" data-copy-link="'+p.id+'" aria-label="'+esc(tr('copyField'))+'">'+ic('copy')+'</button><button class="mini" type="button" data-qr="'+p.id+'" aria-label="QR">'+ic('qr')+'</button></span></div><code data-link="'+p.id+'"></code></div>'+
    '<div class="well"><div class="well-h"><span class="lbl">Base64</span><span class="grow"><button class="mini" type="button" data-copy-b64="'+p.id+'" aria-label="'+esc(tr('copyField'))+'">'+ic('copy')+'</button></span></div><code class="dim">'+esc(p.base64)+'</code></div>'+
    '</div></div>';
  applySecrets();
}
function applySecrets(){
  $$('[data-link]').forEach(el=>{const p=proto(el.getAttribute('data-link'));if(p)el.textContent=prefs.secrets?p.link:p.masked;});
  $$('.fr-v[data-secret]').forEach(el=>{el.textContent=prefs.secrets?el.getAttribute('data-value'):MASK;});
  $$('[data-eye]').forEach(b=>{b.innerHTML=ic(prefs.secrets?'eye':'eyeoff');});
}

/* ============================ feedback ============================ */
const toastEl=$('#toast');let toastTimer=null;
function toast(msg,bad){
  if(!toastEl)return;
  setText('#toastText',msg);
  toastEl.classList.toggle('is-bad',!!bad);toastEl.classList.add('is-on');
  clearTimeout(toastTimer);toastTimer=setTimeout(()=>toastEl.classList.remove('is-on'),1900);
}
function flash(btn){
  if(!btn||btn.dataset.busy||!btn.classList.contains('btn'))return;
  btn.dataset.busy='1';const html=btn.innerHTML;
  btn.classList.add('is-done');btn.innerHTML=ic('check')+'<span>'+esc(tr('btnCopied'))+'</span>';
  setTimeout(()=>{btn.classList.remove('is-done');btn.innerHTML=html;delete btn.dataset.busy;},1400);
}
function legacyCopy(text,ok,fail){
  const ta=document.createElement('textarea');
  ta.value=text;ta.setAttribute('readonly','');ta.style.cssText='position:fixed;top:0;left:-9999px;opacity:0';
  document.body.appendChild(ta);ta.select();
  try{ta.setSelectionRange(0,text.length);}catch(e){}
  let done=false;try{done=document.execCommand('copy');}catch(e){}
  document.body.removeChild(ta);done?ok():fail();
}
function copy(text,btn){
  if(!text){toast(tr('toastNothing'),true);return;}
  const ok=()=>{toast(tr('toastCopied'));flash(btn);};
  const fail=()=>toast(tr('toastCopyFail'),true);
  if(navigator.clipboard&&window.isSecureContext)navigator.clipboard.writeText(text).then(ok).catch(()=>legacyCopy(text,ok,fail));
  else legacyCopy(text,ok,fail);
}
function download(name,content,type){
  try{
    const blob=content instanceof Blob?content:new Blob([content],{type:type||'text/plain;charset=utf-8'});
    const url=URL.createObjectURL(blob),a=document.createElement('a');
    a.href=url;a.download=name;document.body.appendChild(a);a.click();document.body.removeChild(a);
    setTimeout(()=>URL.revokeObjectURL(url),1500);toast(tr('toastSaved',{name}));
  }catch(e){toast(tr('toastDlFail'),true);}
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



/* ============================ overlays ============================ */
let lastFocus=null;
const scrim=$('#scrim');
function openModal(sel){
  const m=$(sel);if(!m)return;
  lastFocus=document.activeElement;scrim.hidden=false;m.hidden=false;document.body.style.overflow='hidden';
  const f=m.querySelector('input,button,select');if(f)f.focus();
}
function closeAll(){
  scrim.hidden=true;$$('.modal').forEach(m=>m.hidden=true);
  $('#drawer').classList.remove('is-open');
  document.body.classList.remove('nav-open');$('#sideScrim').hidden=true;
  document.body.style.overflow='';
  if(lastFocus&&lastFocus.focus)try{lastFocus.focus();}catch(e){}
  lastFocus=null;
}
function openDrawer(){lastFocus=document.activeElement;scrim.hidden=false;$('#drawer').classList.add('is-open');const b=$('#drawer button');if(b)b.focus();}
function toggleNav(open){
  document.body.classList.toggle('nav-open',open);$('#sideScrim').hidden=!open;
}

/* ---- QR modal ---- */
const qrState={matrix:null,value:'',size:300,quiet:4};
function qrTargets(){
  const list=[{id:'sub',label:tr('tgtSub'),value:D.subUrl}];
  D.protocols.forEach(p=>list.push({id:p.id,label:tr('tgtLink',{name:p.name}),value:p.link}));
  if(D.allBase64)list.push({id:'b64',label:tr('tgtB64'),value:D.allBase64});
  return list;
}
function fillQrTargets(sel){
  const s=$('#qrTarget');if(!s)return;
  s.innerHTML=qrTargets().map(x=>'<option value="'+esc(x.id)+'">'+esc(x.label)+'</option>').join('');
  s.value=Array.from(s.options).some(o=>o.value===sel)?sel:'sub';
}
function renderQr(){
  const box=$('#qrBox');if(!box)return;
  const list=qrTargets(),sel=$('#qrTarget').value;
  const x=list.find(i=>i.id===sel)||list[0];
  qrState.value=x.value;qrState.matrix=QR.build(x.value);
  const pb=$('#qrPng'),sb=$('#qrSvg');
  if(!qrState.matrix){
    box.innerHTML='<div class="qr-err">'+tr('qrTooLong')+'</div>';setText('#qrSub',x.label);pb.disabled=sb.disabled=true;return;
  }
  pb.disabled=sb.disabled=false;
  box.innerHTML=QR.svg(qrState.matrix,qrState.size,qrState.quiet);
  setText('#qrSub',x.label+' · '+x.value.length+' '+tr('chars'));
}
function openQr(id){fillQrTargets(id||'sub');renderQr();openModal('#qrModal');}

/* ---- command palette ---- */
const NAV=[
  {id:'overview',k:'navDash',g:'grpStatus',icon:'layout'},
  {id:'path',k:'navPath',g:'grpStatus',icon:'network'},
  {id:'nodes',k:'navNodes',g:'grpStatus',icon:'layers'},
  {id:'subscription',k:'navSub',g:'grpConnect',icon:'link'},
  {id:'config',k:'navConn',g:'grpConnect',icon:'key'}
];
function go(id){
  closeAll();
  const el=document.getElementById(id);
  if(el)el.scrollIntoView({behavior:prefs.motion?'smooth':'auto',block:'start'});
}
function hot(el){if(!el)return;el.classList.add('is-hot');setTimeout(()=>el.classList.remove('is-hot'),1400);}
function gotoNode(id){
  closeAll();
  const el=document.getElementById('node-'+id);
  if(el){el.scrollIntoView({behavior:prefs.motion?'smooth':'auto',block:'center'});hot(el);}
}
function gotoConfig(id){cfgTab=id;renderConfig();go('config');}
function exportLinks(){
  const parts=[D.subUrl,''];
  D.protocols.forEach(p=>{parts.push('# '+p.name);parts.push(p.link);parts.push('');});
  download('xray-sing-links.txt',parts.join('\\n'));
}
const ACT={
  copyUrl:()=>copy(D.subUrl),
  copyB64:()=>copy(D.allBase64),
  qr:()=>openQr('sub'),
  exp:exportLinks,
  theme:()=>{prefs.theme=(root.getAttribute('data-theme')==='dark')?'light':'dark';persist();applyPrefs();},
  secrets:()=>{prefs.secrets=!prefs.secrets;persist();applySecrets();applyPrefs();toast(tr(prefs.secrets?'toastSecretsOn':'toastSecretsOff'));},
  probe:()=>{probe();},
  raw:()=>{window.open(D.subUrl+'?raw=1','_blank','noopener');},
  settings:()=>{closeAll();openDrawer();}
};
function palItems(){
  const items=NAV.map(n=>({label:tr(n.k),hint:tr(n.g),icon:n.icon,run:()=>go(n.id)}));
  items.push({label:tr('navTel'),hint:tr('grpStatus'),icon:'activity',run:()=>go('telemetry')});
  [['actCopyUrl','copy','copyUrl'],['actCopyB64','key','copyB64'],['actQr','qr','qr'],['actExport','download','exp'],['actRaw','zap','raw'],['actProbe','refresh','probe'],['actTheme','sun','theme'],['actSecrets','eye','secrets'],['navCustomize','sliders','settings']]
    .forEach(a=>items.push({label:tr(a[0]),hint:'',icon:a[1],run:ACT[a[2]]}));
  return items;
}
let palList=[],palSel=0;
function palRender(){
  const q=$('#palInput').value.trim().toLowerCase();
  palList=palItems().filter(i=>!q||(i.label+' '+i.hint).toLowerCase().includes(q));
  if(palSel>=palList.length)palSel=0;
  $('#palList').innerHTML=palList.length?palList.map((i,n)=>'<div data-pal="'+n+'" class="pal-i'+(n===palSel?' is-sel':'')+'" role="option">'+ic(i.icon)+'<span>'+esc(i.label)+'</span><em>'+esc(i.hint)+'</em></div>').join(''):'<div class="pal-empty">'+esc(tr('palEmpty'))+'</div>';
  const s=$('#palList .is-sel');if(s&&s.scrollIntoView)s.scrollIntoView({block:'nearest'});
}
function palOpen(){$('#palInput').value='';palSel=0;openModal('#palModal');palRender();}
function palRun(n){const it=palList[n];if(!it)return;closeAll();setTimeout(it.run,30);}

/* ============================ events ============================ */
document.addEventListener('click',e=>{
  const x=e.target;if(!x||!x.closest)return;
  let el;
  if((el=x.closest('[data-copy-sub]'))){copy(D.subUrl,el);return;}
  if((el=x.closest('[data-copy-b64-all]'))){copy(D.allBase64,el);return;}
  if((el=x.closest('[data-copy-link]'))){const p=proto(el.getAttribute('data-copy-link'));if(p)copy(p.link,el);return;}
  if((el=x.closest('[data-copy-b64]'))){const p=proto(el.getAttribute('data-copy-b64'));if(p)copy(p.base64,el);return;}
  if((el=x.closest('[data-copy-field]'))){
    const parts=el.getAttribute('data-copy-field').split(':'),p=proto(parts[0]);
    if(p)copy(fld(p,parts[1]),el);return;
  }
  if((el=x.closest('[data-qr]'))){openQr(el.getAttribute('data-qr'));return;}
  if((el=x.closest('[data-goto]'))){const id=el.getAttribute('data-goto');gotoConfig(id);return;}
  if((el=x.closest('[data-jump]'))){gotoNode(el.getAttribute('data-jump'));return;}
  if(x.closest('[data-eye]')){ACT.secrets();return;}
  if((el=x.closest('[data-tab]'))){cfgTab=el.getAttribute('data-tab');renderConfig();return;}
  if((el=x.closest('[data-pref]'))){
    const k=el.getAttribute('data-pref'),v=el.getAttribute('data-val');
    prefs[k]=(typeof DEFAULTS[k]==='boolean')?(v==='true'):v;persist();applyPrefs();
    if(k==='motion'){edgeKey='';drawEdges(true);}
    return;
  }
  if((el=x.closest('[data-toggle]'))){
    const k=el.getAttribute('data-toggle');prefs[k]=!prefs[k];persist();applyPrefs();
    if(k==='secrets')applySecrets();
    if(k==='motion')drawEdges(true);
    if(k==='probe'){updateHealth();if(prefs.probe){probe();schedule();}else clearTimeout(probeTimer);}
    return;
  }
  if((el=x.closest('[data-act]'))){const f=ACT[el.getAttribute('data-act')];if(f)f();return;}
  if((el=x.closest('[data-navgroup]'))){el.parentElement.classList.toggle('is-open');return;}
  if((el=x.closest('[data-nav]'))){e.preventDefault();go(el.getAttribute('data-nav'));return;}
  if(x.closest('[data-close]')){closeAll();return;}
  if(x.closest('#menuBtn')){toggleNav(true);return;}
  if(x.closest('#searchBtn')){palOpen();return;}
  if(x.closest('[data-open-settings]')){ACT.settings();return;}
  if((el=x.closest('[data-pal]'))){palRun(parseInt(el.getAttribute('data-pal'),10));return;}
  if(x.closest('#qrMini')){openQr('sub');return;}
});
scrim.addEventListener('click',closeAll);
$('#sideScrim').addEventListener('click',()=>toggleNav(false));
$$('.modal').forEach(m=>m.addEventListener('click',e=>{if(e.target===m)closeAll();}));
document.addEventListener('keydown',e=>{
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();palOpen();return;}
  if(e.key==='/'&&!/^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement||{}).tagName||'')){e.preventDefault();palOpen();return;}
  if(e.key==='Escape'){closeAll();return;}
  if(!$('#palModal').hidden){
    if(e.key==='ArrowDown'){e.preventDefault();palSel=Math.min(palList.length-1,palSel+1);palRender();}
    else if(e.key==='ArrowUp'){e.preventDefault();palSel=Math.max(0,palSel-1);palRender();}
    else if(e.key==='Enter'){e.preventDefault();palRun(palSel);}
  }
});
$('#palInput').addEventListener('input',()=>{palSel=0;palRender();});
$('#qrTarget').addEventListener('change',renderQr);
$$('#qrSizeSeg button').forEach(b=>b.addEventListener('click',()=>{
  qrState.size=parseInt(b.getAttribute('data-qrsize'),10);
  $$('#qrSizeSeg button').forEach(y=>y.classList.toggle('is-on',y===b));renderQr();
}));
$('#qrPng').addEventListener('click',()=>{
  if(!qrState.matrix)return;
  const cv=QR.png(qrState.matrix,Math.max(600,qrState.size*2),qrState.quiet),name='xray-sing-'+$('#qrTarget').value+'.png';
  if(cv.toBlob)cv.toBlob(b=>{if(b)download(name,b);},'image/png');
  else{const a=document.createElement('a');a.href=cv.toDataURL('image/png');a.download=name;a.click();toast(tr('toastSaved',{name}));}
});
$('#qrSvg').addEventListener('click',()=>{if(qrState.matrix)download('xray-sing-'+$('#qrTarget').value+'.svg',QR.svg(qrState.matrix,qrState.size,qrState.quiet),'image/svg+xml');});
$('#qrCopy').addEventListener('click',function(){copy(qrState.value,this);});
$('#intervalSel').addEventListener('change',function(){prefs.interval=parseInt(this.value,10)||10000;persist();if(prefs.probe)schedule();});
$('#resetBtn').addEventListener('click',()=>{
  prefs=Object.assign({},DEFAULTS);persist();applyPrefs();applySecrets();drawEdges(true);schedule();updateHealth();toast(tr('toastReset'));
});
$('#probeNow').addEventListener('click',()=>probe());

/* ============================ scroll spy ============================ */
const GROUP={overview:'grpStatus',path:'grpStatus',nodes:'grpStatus',subscription:'grpConnect',config:'grpConnect'};
const LABEL={overview:'navDash',path:'navPath',nodes:'navNodes',subscription:'navSub',config:'navConn'};
let spyBusy=false;
function spy(){
  spyBusy=false;
  let cur='overview';
  NAV.forEach(n=>{const el=document.getElementById(n.id);if(el&&el.getBoundingClientRect().top<=110)cur=n.id;});
  if(window.innerHeight+window.scrollY>=document.documentElement.scrollHeight-4)cur=NAV[NAV.length-1].id;
  $$('.nav-sub a').forEach(a=>a.classList.toggle('is-active',a.getAttribute('data-nav')===cur));
  $$('.nav-g').forEach(g=>g.classList.toggle('has-active',!!g.querySelector('.nav-sub a.is-active')));
  setText('#crGroup',tr(GROUP[cur]));setText('#crPage',tr(LABEL[cur]));
}
window.addEventListener('scroll',()=>{if(!spyBusy){spyBusy=true;requestAnimationFrame(spy);}},{passive:true});

/* ============================ probe loop ============================ */
let probeTimer=null;
function probe(){
  if(st.probing)return;
  st.probing=true;updateHealth();
  const bar=$('#tbProgress');if(bar)bar.style.width='35%';
  const t0=performance.now();
  const ctrl=window.AbortController?new AbortController():null;
  const to=setTimeout(()=>{if(ctrl)ctrl.abort();},6000);
  fetch('/healthz',{cache:'no-store',signal:ctrl?ctrl.signal:undefined})
    .then(r=>{if(!r.ok)throw new Error('bad');return r.json();})
    .then(j=>{
      clearTimeout(to);
      const ms=Math.max(1,Math.round(performance.now()-t0));
      const prev=st.lat.length?st.lat[st.lat.length-1]:null;
      st.total++;push(st.lat,ms);push(st.jit,prev!==null?Math.abs(ms-prev):0);
      st.ok=true;st.core=j.core;st.uptime=j.uptime||0;
      st.lastTime=new Date().toLocaleTimeString(D.lang==='ru'?'ru-RU':'en-GB');
      if(bar){bar.style.width='100%';setTimeout(()=>{bar.style.width='0';},400);}
    })
    .catch(()=>{
      clearTimeout(to);
      st.total++;st.miss++;push(st.lat,null);push(st.jit,null);st.ok=false;st.lastTime='';
      if(bar)bar.style.width='0';
    })
    .then(()=>{st.probing=false;updateAll();});
}
function schedule(){
  clearTimeout(probeTimer);
  if(!prefs.probe)return;
  probeTimer=setTimeout(()=>{if(!document.hidden)probe();schedule();},prefs.interval);
}
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&prefs.probe)probe();});
function updateAll(){updateHealth();updateTiles();updateTel();updatePath();}

/* ============================ boot ============================ */
buildTiles();renderPath();buildTel();renderCards();renderConfig();
fillQrTargets('sub');
(function(){const m=QR.build(D.subUrl),b=$('#qrMini');if(b&&m)b.innerHTML=QR.svg(m,168,2);})();
applyPrefs();applySecrets();updateAll();spy();
if(window.ResizeObserver){new ResizeObserver(()=>drawEdges(true)).observe($('#pathWrap'));}
else window.addEventListener('resize',()=>drawEdges(true));
setTimeout(()=>drawEdges(true),60);
if(prefs.probe){probe();schedule();}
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
