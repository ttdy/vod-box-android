const express = require('express');
const path = require('path');
const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// ---------- 采集源配置（可在 config.json 中增删，格式：key -> { name, api, format: json|rss, cats: [分类id->名称] }）----------
const DEFAULT_SOURCES = {
  liangzi: {
    name: '量子资源',
    api: 'http://cj.lziapi.com/api.php/provide/vod/',
    format: 'json',
    cats: [
      { id: '1', name: '电影' }, { id: '2', name: '电视剧' },
      { id: '3', name: '综艺' }, { id: '4', name: '动漫' },
    ],
  },
  hongniu: {
    name: '红牛资源',
    api: 'https://www.hongniuzy2.com/api.php/provide/vod/',
    format: 'json',
    cats: [
      { id: '1', name: '电影' }, { id: '2', name: '电视剧' },
      { id: '3', name: '综艺' }, { id: '4', name: '动漫' },
    ],
  },
  feifan: {
    name: '非凡资源',
    api: 'https://cj.ffzyapi.com/api.php/provide/vod/',
    format: 'json',
    cats: [
      { id: '1', name: '电影' }, { id: '2', name: '电视剧' },
      { id: '3', name: '综艺' }, { id: '4', name: '动漫' },
    ],
  },
  tiankong: {
    name: '天空资源',
    api: 'https://api.1080zyku.com/api.php/provide/vod/',
    format: 'rss',
    cats: [],
  },
};

// ---------- 配置解析 ----------
// config.json 顶层：源 key -> {name,api,format,cats}；可选控制键：
//   remoteConfigUrl : 外部接口配置(json)链接，服务启动/每60秒拉取，拉取成功即覆盖本地源（失败沿用本地）；可填字符串或数组，数组按顺序回退
//   _pro            : { 源key -> {...} }，用于高级模式(/aaa 或 mode=pro)的采集源
function isSource(v) {
  return !!v && typeof v === 'object' && typeof v.api === 'string';
}

function isIPv4(s) {
  return typeof s === 'string' && /^(?:\d{1,3}\.){3}\d{1,3}$/.test(s.trim()) && s.trim().split('.').every((n) => Number(n) <= 255);
}

function parseConfig(raw) {
  const out = { remoteConfigUrls: [], sources: {}, sourcesPro: {}, cfIpPool: [] };
  if (!raw || typeof raw !== 'object') return out;
  for (const k of Object.keys(raw)) {
    const v = raw[k];
    if (k === 'remoteConfigUrl') {
      const add = (one) => { if (typeof one === 'string' && one.trim()) out.remoteConfigUrls.push(one.trim()); };
      if (Array.isArray(v)) v.forEach(add); else add(v);
    } else if (k === 'cfIpPool' && Array.isArray(v)) {
      out.cfIpPool = v.filter(isIPv4).map((s) => s.trim());
    } else if (k === '_pro' && v && typeof v === 'object') {
      for (const pk of Object.keys(v)) if (isSource(v[pk])) out.sourcesPro[pk] = v[pk];
    } else if (isSource(v)) {
      out.sources[k] = v;
    }
  }
  return out;
}

function readLocalConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
  } catch (e) {
    return {};
  }
}

const _cfg = parseConfig(readLocalConfig());
let SOURCES = Object.assign({}, DEFAULT_SOURCES, _cfg.sources);
let CONFIG_VERSION = 0;   // 远程配置版本号：远程源集合变化时递增，前端据此决定是否刷新
const REMOTE_CONFIG_URLS = _cfg.remoteConfigUrls;

// 移动网络下运营商可能对采集站/媒体域名做 TLS 阻断，且部分域名后缀会被整体限制：
// 直连失败时自动回退到 CF 中转，中转按以下域名顺序尝试（CC.CD 后缀已被运营商限制，故不列入）
const RELAY_BASES = [
  'https://tvgg.de5.net/api/relay',
  'https://vod-box.pages.dev/api/relay',
  'https://tvdd.us.ci/api/relay',
  'https://ttys.cn.mt/api/relay',
];
const RELAY_TOKEN = 'vb-relay-7c41f0a9';
const RELAY_TIMEOUT = 6000;
const RELAY_PROBE_TTL = 10 * 60 * 1000;   // 测速结果缓存 10 分钟
const PHP_HOSTS = [
  'https://tttv.66ghz.com',
  'https://tttv.10001mb.com',
];
const PHP_COOKIE_TTL = 5 * 60 * 60 * 1000;
const _phpCookies = Object.create(null);
let _relayPreferred = 0;
let _relayRanked = null;                   // 按当前网络测速排序后的中转域名
let _relayRankedAt = 0;

// ---------- Cloudflare 优选（方法一：多域名测速；方法二：边缘 IP 优选）----------
// 多域名：rankedRelayBases() 已按当前网络测速排序中转域名。
// IP 优选：Cloudflare 为 Anycast，任一官方边缘 IP 均可服务其上的域名；
// 采样一组候选 IP 现场测 TCP 443 延迟，选最快的直连（SNI 仍用域名，证书校验不受影响）。
const CF_HOSTS = Array.from(new Set(
  RELAY_BASES.map((u) => { try { return new URL(u).host; } catch (e) { return ''; } }).filter(Boolean)
));
// 内置兜底池；远程 abc.json 的 cfIpPool 可覆盖（远程失败沿用内置）
const BUILTIN_CF_IP_POOL = [
  '188.114.96.1', '104.17.0.1', '188.114.97.1', '188.114.99.1',
  '104.16.96.1', '190.93.244.1', '104.16.128.1', '162.159.128.1',
  '190.93.245.1', '104.16.224.1', '104.18.0.1', '104.16.64.1',
  '104.16.0.1', '104.26.10.1', '104.16.160.1', '104.20.0.1',
  '104.21.48.1', '104.16.192.1', '190.93.247.1', '104.25.0.1',
  '104.16.32.1', '162.159.193.1', '104.21.80.1', '141.101.121.1',
  '104.24.0.1', '104.21.2.72', '104.21.30.178', '162.159.192.1',
  '104.19.0.1', '104.21.0.1', '104.21.112.1',
];
let CF_IP_POOL = _cfg.cfIpPool.length ? _cfg.cfIpPool : BUILTIN_CF_IP_POOL;
// 晚高峰(北京时间 18:00-02:00)网络拥堵变化快，缩短缓存并切换更主动
function isPeakHour() {
  const h = new Date().getHours();
  return (h >= 18 || h < 2);
}
function cfIpTtl() { return isPeakHour() ? 3 * 60 * 1000 : 10 * 60 * 1000; }
const CF_IP_PROBE_TIMEOUT = 1500;
let _cfBestIp = null;
let _cfBestIpAt = 0;
let _cfIpInflight = null;

function tcpProbe(ip, port, timeout) {
  return new Promise((resolve) => {
    const start = Date.now();
    const sock = net.connect({ host: ip, port: port, family: 4 });
    let done = false;
    const finish = (ok) => {
      if (done) return; done = true;
      try { sock.destroy(); } catch (e) { /* ignore */ }
      resolve(ok ? Date.now() - start : Infinity);
    };
    sock.setTimeout(timeout);
    sock.on('connect', () => finish(true));
    sock.on('timeout', () => finish(false));
    sock.on('error', () => finish(false));
  });
}

// 用 HTTPS 直连某 IP（SNI 保持域名）测真实 TTFB；失败返回 Infinity
function httpsTtfbProbe(host, ip, path, timeout) {
  return new Promise((resolve) => {
    const start = Date.now();
    let done = false;
    const finish = (ok) => {
      if (done) return; done = true;
      resolve(ok ? Date.now() - start : Infinity);
    };
    try {
      const req = https.request({
        host: ip,
        servername: host,          // SNI 用域名，证书校验走域名
        path: path,
        method: 'GET',
        port: 443,
        headers: { 'User-Agent': UA, 'Accept': '*/*' },
        timeout: timeout,
      }, (res) => {
        res.once('data', () => finish(true));
        res.once('end', () => finish(true));
        res.on('error', () => finish(false));
        res.resume();
      });
      req.on('timeout', () => { req.destroy(); finish(false); });
      req.on('error', () => finish(false));
      req.end();
    } catch (e) { finish(false); }
  });
}

async function probeCfIps(force) {
  const now = Date.now();
  if (!force && _cfBestIp && now - _cfBestIpAt < cfIpTtl()) return _cfBestIp;
  if (_cfIpInflight) {
    if (!force) return _cfIpInflight;
    try { await _cfIpInflight; } catch (e) { /* ignore */ }
    return probeCfIps(true);
  }
  _cfIpInflight = (async () => {
    try {
      const results = await Promise.all(CF_IP_POOL.map(async (ip) => ({ ip: ip, t: await tcpProbe(ip, 443, CF_IP_PROBE_TIMEOUT) })));
      const ok = results.filter((r) => isFinite(r.t)).sort((a, b) => a.t - b.t);
      if (ok.length) {
        // TCP 握手快不代表 TLS/HTTP 快：对前 5 名用真实 HTTPS TTFB 复测，选最快
        let chosen = ok[0];
        const host = CF_HOSTS[0];
        if (host) {
          const top = ok.slice(0, 5);
          const ttfb = await Promise.all(top.map(async (r) => ({
            ip: r.ip, t: await httpsTtfbProbe(host, r.ip, '/abc.json?_t=' + Date.now(), 3000),
          })));
          const best = ttfb.filter((x) => isFinite(x.t)).sort((a, b) => a.t - b.t)[0];
          if (best) chosen = { ip: best.ip, t: best.t };
          else chosen = ok[0]; // TTFB 全失败则回退到纯 TCP 最优
        }
        _cfBestIp = chosen.ip;
        _cfBestIpAt = Date.now();
        console.log('[cf-ip] 优选 IP ' + chosen.ip + '（' + Math.round(chosen.t) + 'ms' + (isPeakHour() ? '，高峰' : '') + '，候选 ' + ok.length + ' 个可达）');
      }
    } catch (e) { /* 保留旧值 */ }
    return _cfBestIp;
  })();
  try { return await _cfIpInflight; } finally { _cfIpInflight = null; }
}

// 仅对 Cloudflare 域名返回优选 IP 的 lookup；其他域名返回 undefined 使用系统 DNS
function cfLookupFor(host) {
  if (!_cfBestIp || !host) return undefined;
  if (!CF_HOSTS.some((h) => host === h || host.endsWith('.' + h))) return undefined;
  return (h, opts, cb) => cb(null, _cfBestIp, 4);
}

function isPublicHttpUrl(u) {
  if (!/^https?:\/\//i.test(u)) return false;
  return !/^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\]|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(u);
}

function isRelayUrl(u) {
  return RELAY_BASES.some((b) => u.startsWith(b));
}

// 实测各中转域名的连通性与延迟，返回按当前网络排序的列表（最快在前，不可达排最后兜底）
async function rankedRelayBases(force) {
  if (!force && _relayRanked && Date.now() - _relayRankedAt < RELAY_PROBE_TTL) return _relayRanked;
  const probes = await Promise.all(RELAY_BASES.map(async (base) => {
    const origin = base.replace(/\/api\/relay$/, '');
    const t0 = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    try {
      const r = await fetch(origin + '/api/sources', { signal: ctrl.signal });
      if (!r.ok) return null;
      await r.text();
      return { base, ms: Date.now() - t0 };
    } catch (e) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }));
  const ok = probes.filter(Boolean).sort((a, b) => a.ms - b.ms);
  const ranked = ok.map((x) => x.base);
  for (const b of RELAY_BASES) if (!ranked.includes(b)) ranked.push(b);
  _relayRanked = ranked;
  _relayRankedAt = Date.now();
  console.log('[relay] 中转测速: ' + (ok.length
    ? ok.map((x) => x.base.replace(/^https?:\/\//, '') + '(' + x.ms + 'ms)').join(' > ')
    : '全部不可达，保持默认顺序'));
  return ranked;
}

// 优先用测速最优域名；未测速时回退到"记住上次成功域名"的顺序
function orderedRelayBases() {
  if (_relayRanked && _relayRanked.length) return _relayRanked;
  if (!_relayPreferred) return RELAY_BASES;
  return RELAY_BASES.slice(_relayPreferred).concat(RELAY_BASES.slice(0, _relayPreferred));
}

function relayUrlsFor(target, referer) {
  return orderedRelayBases().map((base) => ({
    base,
    url: base + (base.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(RELAY_TOKEN)
      + '&u=' + encodeURIComponent(target)
      + (referer ? '&ref=' + encodeURIComponent(referer) : ''),
  }));
}

function markRelayOk(u) {
  const i = RELAY_BASES.findIndex((b) => u.startsWith(b));
  if (i > 0) _relayPreferred = i;
}

// 远程配置刷新（依赖下方 fetchText，调用时机晚于其定义即可）
let _remoteFetchedAt = 0;
let _remoteReady = false;
let _remoteInflight = null;
const REMOTE_REFRESH_MS = 60 * 1000;             // 拉取失败后的重试间隔
const REMOTE_REFRESH_OK_MS = 10 * 60 * 1000;     // 拉取成功后的刷新间隔
// 远程配置磁盘缓存：升级后首次启动即使网络差，也先用上次成功的远程源，避免首屏落到内置源。
// Android 下写 filesDir/vodbox-cache，升级重建 nodejs-project 时不会被清掉。
const REMOTE_CACHE_DIR = process.env.VODBOX_CACHE_DIR
  || (process.platform === 'android' ? path.join(__dirname, '..', 'vodbox-cache') : path.join(__dirname, 'cache'));
const REMOTE_CACHE_FILE = path.join(REMOTE_CACHE_DIR, 'remote-config.json');

// 源集合签名：用于判断远程配置是否真的改变了源，未变化就不通知前端刷新，避免列表闪烁
function sourcesSignature(src) {
  return Object.keys(src).sort().map((k) => k + '|' + ((src[k] && src[k].api) || '')).join(';');
}

// 应用远程配置：源集合整体替换本地；某集合为空时保留本地兜底
function applyRemoteConfig(rem) {
  if (Object.keys(rem.sources).length) {
    if (sourcesSignature(rem.sources) !== sourcesSignature(SOURCES)) CONFIG_VERSION++;
    SOURCES = rem.sources;
  }
  if (Object.keys(rem.sourcesPro).length) SOURCES_PRO = rem.sourcesPro;
  if (rem.cfIpPool.length && JSON.stringify(rem.cfIpPool) !== JSON.stringify(CF_IP_POOL)) {
    CF_IP_POOL = rem.cfIpPool;
    _cfBestIp = null;
    _cfBestIpAt = 0;
    console.log(`[cf-ip] 远程优选池已更新(${CF_IP_POOL.length} 个)`);
    probeCfIps(true).catch(() => {});
  }
}

function loadRemoteCache() {
  try {
    const txt = fs.readFileSync(REMOTE_CACHE_FILE, 'utf8');
    const rem = parseConfig(JSON.parse(txt));
    if (!Object.keys(rem.sources).length) return false;
    applyRemoteConfig(rem);
    _remoteReady = true;
    _remoteFetchedAt = Date.now();
    console.log(`[config] 已用缓存远程配置启动(${Object.keys(rem.sources).length} 个源)`);
    return true;
  } catch (e) {
    return false;
  }
}

function saveRemoteCache(txt) {
  try {
    fs.mkdirSync(path.dirname(REMOTE_CACHE_FILE), { recursive: true });
    fs.writeFileSync(REMOTE_CACHE_FILE, txt);
  } catch (e) { /* 只读目录时忽略 */ }
}

function fetchRemoteConfigOnce(rcUrl) {
  return fetchText(rcUrl, { timeout: 6000 }).then((txt) => {
    const rem = parseConfig(JSON.parse(txt));
    if (!Object.keys(rem.sources).length) throw new Error('empty sources');
    return { rem, txt, url: rcUrl };
  });
}

async function refreshFromRemote(force) {
  if (!REMOTE_CONFIG_URLS.length) return _remoteReady;
  const now = Date.now();
  // 非强制：成功后在刷新间隔内、失败后在重试间隔内都直接返回，避免每个请求都阻塞拉取
  const ttl = _remoteReady ? REMOTE_REFRESH_OK_MS : REMOTE_REFRESH_MS;
  if (!force && _remoteFetchedAt && now - _remoteFetchedAt < ttl) return _remoteReady;
  // 有进行中的拉取则复用之，防止并发
  if (_remoteInflight) return _remoteInflight;
  _remoteInflight = (async () => {
    // 多地址并行拉取，谁先返回有效配置用谁，避免逐个回退累加等待
    const got = await firstNonNull(REMOTE_CONFIG_URLS.map(fetchRemoteConfigOnce));
    if (!got) {
      _remoteFetchedAt = Date.now();
      console.error('[config] 全部远程配置地址均失败，沿用本地/缓存');
      return false;
    }
    applyRemoteConfig(got.rem);
    saveRemoteCache(got.txt);
    _remoteFetchedAt = Date.now();
    _remoteReady = true;
    console.log(`[config] 远程接口配置已生效(${Object.keys(got.rem.sources).length} 个源): ${got.url}`);
    return true;
  })();
  try {
    return await _remoteInflight;
  } finally {
    _remoteInflight = null;
  }
}

function startRemoteConfigRefresh() {
  if (!REMOTE_CONFIG_URLS.length) return;
  const tick = () => {
    refreshFromRemote(true).then(() => {
      setTimeout(tick, _remoteReady ? REMOTE_REFRESH_OK_MS : REMOTE_REFRESH_MS);
    });
  };
  tick();
}

// ---------- 高级模式采集源（/aaa 路径，如意接口）----------
const DEFAULT_SOURCES_PRO = {
  ruyi: {
    name: '如意资源',
    api: 'https://cj.rycjapi.com/api.php/provide/vod/',
    format: 'json',
    cats: [
      { id: '1', name: '电影' }, { id: '2', name: '电视剧' },
      { id: '3', name: '综艺' }, { id: '4', name: '动漫' },
    ],
  },
  liangzi: {
    name: '量子资源',
    api: 'http://cj.lziapi.com/api.php/provide/vod/',
    format: 'json',
    cats: [
      { id: '1', name: '电影' }, { id: '2', name: '电视剧' },
      { id: '3', name: '综艺' }, { id: '4', name: '动漫' },
    ],
  },
};
let SOURCES_PRO = Object.assign({}, DEFAULT_SOURCES_PRO, _cfg.sourcesPro);

// ---------- 基础工具 ----------
const agent = new https.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 4 });

function fetchBufDirect(url, { referer, timeout = 15000, headers = {} } = {}) {
  const u = new URL(url);
  const mod = u.protocol === 'https:' ? https : http;
  const lookup = u.protocol === 'https:' ? cfLookupFor(u.hostname) : undefined;
  const opts = {
    headers: {
      'User-Agent': UA,
      'Accept': '*/*',
      ...(referer ? { Referer: referer } : {}),
      ...headers,
    },
    method: 'GET',
    agent: u.protocol === 'https:' ? agent : undefined,
    ...(lookup ? { lookup } : {}),
  };
  return new Promise((resolve, reject) => {
    const req = mod.request(u, opts, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        const next = new URL(res.headers.location, u).toString();
        res.resume();
        return fetchBufDirect(next, { referer, timeout, headers }).then(resolve, reject);
      }
      if (code >= 400) {
        res.resume();
        return reject(new Error(`HTTP ${code} for ${url}`));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

// 直连失败（运营商 TLS 阻断 / 超时 / 错误状态）时，自动经 CF 中转重试（多域名按序）
async function fetchBuf(url, opts = {}) {
  try {
    return await fetchBufDirect(url, opts);
  } catch (e) {
    if (!isPublicHttpUrl(url) || isRelayUrl(url)) throw e;
    await rankedRelayBases();
    for (const r of relayUrlsFor(url, opts.referer)) {
      try {
        const buf = await fetchBufDirect(r.url, { timeout: RELAY_TIMEOUT });
        markRelayOk(r.url);
        return buf;
      } catch (e2) { /* 试下一个 */ }
    }
    throw e;
  }
}

const fetchText = async (url, o = {}) => (await fetchBuf(url, o)).toString('utf8');
const fetchTextDirect = async (url, o = {}) => (await fetchBufDirect(url, o)).toString('utf8');

// 判断采集站返回内容是否可用（移动网络下运营商可能返回 200 的拦截页，导致解析不出数据）
function looksBrokenBody(text, s) {
  const t = (text || '').trim();
  if (!t) return true;
  if (s && s.format === 'rss') return !/<(rss|list|video|channel)\b/i.test(t);
  try { return !JSON.parse(t); } catch (e) { return true; }
}

// 直连超时：WiFi/运营商干扰下缩短到 5 秒，减少无效等待
const DIRECT_TIMEOUT = 5000;
// 上游媒体流空闲看门狗：响应建立后长时间无数据（或客户端长时间不消费导致背压）即断开，
// 避免卡死的连接占满按 host 的 keep-alive 连接池，导致整个采集源无法播放
const MEDIA_IDLE_TIMEOUT = 30000;
// 直连首字节超时：对冲竞速下它只决定「最坏何时放弃直连」，中转已在 600ms 并行，
// 因此放宽到 4 秒，避免把 2~3 秒才响应的直连误杀（中转回源本身要 3~4 秒）
const MEDIA_FIRST_BYTE_TIMEOUT = 4000;
// 中转首字节超时独立设置：CF 中转回源实测 3~4 秒，必须给足，不能跟随直连超时
const RELAY_FIRST_BYTE_TIMEOUT = 7000;
// 中转候选总预算：多个候选依次超时会让客户端长时间拿不到响应，超过预算直接失败
const RELAY_TOTAL_BUDGET = 10000;
// 媒体分片短缓存：拖动/回看会重复请求相同分片，命中内存即可秒出，也避免重复回源
const MEDIA_CACHE_TTL = 60 * 1000;
const MEDIA_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const MEDIA_CACHE_MAX_ITEM = 4 * 1024 * 1024;
const _mediaCache = new Map();
let _mediaCacheBytes = 0;
function mediaCacheGet(key) {
  const e = _mediaCache.get(key);
  if (!e) return null;
  if (Date.now() - e.at > MEDIA_CACHE_TTL) {
    _mediaCache.delete(key); _mediaCacheBytes -= e.buf.length; return null;
  }
  // 命中后刷新 LRU 顺序
  _mediaCache.delete(key); _mediaCache.set(key, e);
  return e;
}
function mediaCachePut(key, buf, type) {
  if (!buf || !buf.length || buf.length > MEDIA_CACHE_MAX_ITEM) return;
  if (_mediaCache.has(key)) return;
  _mediaCache.set(key, { buf, type, at: Date.now() });
  _mediaCacheBytes += buf.length;
  while (_mediaCacheBytes > MEDIA_CACHE_MAX_BYTES && _mediaCache.size) {
    const k = _mediaCache.keys().next().value;
    const e = _mediaCache.get(k); _mediaCache.delete(k); _mediaCacheBytes -= e.buf.length;
  }
}
function serveCachedMedia(res, entry) {
  res.statusCode = 200;
  res.setHeader('Content-Type', entry.type || 'application/octet-stream');
  res.setHeader('Content-Length', entry.buf.length);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('X-VB-Cache', 'hit');
  try { res.end(entry.buf); } catch (e) {}
}
// 直连失败冷却：某源连续多次直连失败后才短暂走中转。
// 避免单次瞬时失败（如拖动进度条时的中断、采集站偶发抖动）就把整源拉黑；任一次直连成功即清零计数
const DIRECT_FAIL_COOLDOWN = 90 * 1000;
const DIRECT_FAIL_THRESHOLD = 3;
const _directFailAt = Object.create(null);
const _directFailCount = Object.create(null);

function directBlocked(key) {
  return !!key && _directFailAt[key] && Date.now() - _directFailAt[key] < DIRECT_FAIL_COOLDOWN;
}
function markDirectFail(key) {
  if (!key) return;
  const n = (_directFailCount[key] || 0) + 1;
  _directFailCount[key] = n;
  if (n >= DIRECT_FAIL_THRESHOLD) _directFailAt[key] = Date.now();
}
function markDirectOk(key) {
  if (!key) return;
  delete _directFailAt[key];
  delete _directFailCount[key];
}

// 经 CF 中转取一次文本，成功返回内容，失败返回空串
async function relayTextOnce(url, referer, s) {
  if (!isPublicHttpUrl(url) || isRelayUrl(url)) return '';
  await rankedRelayBases();
  for (const r of relayUrlsFor(url, referer)) {
    try {
      const t = await fetchTextDirect(r.url, { timeout: RELAY_TIMEOUT });
      if (!looksBrokenBody(t, s)) { markRelayOk(r.url); return t; }
    } catch (e) { /* 试下一个 */ }
  }
  return '';
}

// 经 CF 中转取一次原始文本（不校验内容格式），用于播放列表回退
async function relayTextRaw(url, referer) {
  if (!isPublicHttpUrl(url) || isRelayUrl(url)) return '';
  await rankedRelayBases();
  for (const r of relayUrlsFor(url, referer)) {
    try {
      const t = await fetchTextDirect(r.url, { timeout: RELAY_TIMEOUT });
      if (t) { markRelayOk(r.url); return t; }
    } catch (e) { /* 试下一个 */ }
  }
  return '';
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// 等待第一个非空结果；全部为空则返回 null
function firstNonNull(promises) {
  return new Promise((resolve) => {
    let left = promises.length;
    let settled = false;
    promises.forEach((p) => {
      Promise.resolve(p).then((v) => {
        if (settled) return;
        if (v != null) { settled = true; resolve(v); return; }
        if (--left === 0) { settled = true; resolve(null); }
      }, () => { if (!settled && --left === 0) { settled = true; resolve(null); } });
    });
  });
}

// 采集接口取数：直连与 CF 中转并行竞速，谁先返回有效内容用谁，避免直连被干扰时白等超时
// DIRECT_FAIL_COOLDOWN 内已知直连不可用的源，直接走中转
const HEDGE_MS = 1200;
async function fetchTextChecked(url, s) {
  const referer = originOf(s && s.api ? s.api : url);
  const key = referer || originOf(url);

  let directDone = false, directOk = false;
  const directTask = (async () => {
    if (directBlocked(key)) { directDone = true; return null; }
    try {
      const t = await fetchText(url, { referer, timeout: DIRECT_TIMEOUT });
      if (!looksBrokenBody(t, s)) { markDirectOk(key); directOk = true; directDone = true; return t; }
    } catch (e) { /* 转由中转处理 */ }
    markDirectFail(key);
    directDone = true;
    return null;
  })();

  const relayTask = (async () => {
    const start = Date.now();
    while (!directDone && Date.now() - start < HEDGE_MS) await sleep(100);
    if (directOk) return null;
    return (await relayTextOnce(url, referer, s)) || null;
  })();

  const v = await firstNonNull([directTask, relayTask]);
  return v == null ? '' : v;
}

function originOf(u) {
  try { return new URL(u).origin; } catch (e) { return ''; }
}

function absUrl(base, rel) {
  try { return new URL(rel, base).toString(); } catch (e) { return rel; }
}

// ---------- 数据转换 ----------
function decodeEntities(s) {
  if (!s) return '';
  return s.replace(/<!\[CDATA\[(.*?)\]\]>/gs, '$1')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

function parseXmlList(xml) {
  // 从 RSS/XML 中提取 video 节点文本（宽松解析，兼容 CDATA 与实体）
  const items = [];
  const re = /<video>([\s\S]*?)<\/video>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const raw = m[1];
    const field = (tag) => {
      const fm = raw.match(new RegExp(`<${tag}>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/${tag}>`));
      return fm ? decodeEntities(fm[1].trim()) : '';
    };
    const dd = [];
    const dlRe = /<dd\s+flag="([^"]*)"(?:[^>]*)>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/dd>/g;
    let dm;
    while ((dm = dlRe.exec(raw)) !== null) dd.push({ flag: dm[1], url: decodeEntities(dm[2].trim()) });
    items.push({
      vod_id: field('id'),
      vod_name: field('name'),
      type_id: field('tid'),
      type_name: field('type'),
      vod_pic: field('pic'),
      vod_remarks: field('note'),
      vod_year: field('year'),
      vod_area: field('area'),
      vod_lang: field('lang'),
      vod_actor: field('actor'),
      vod_director: field('director'),
      vod_content: field('des'),
      vod_play_from: dd.map((d) => d.flag).join(','),
      vod_play_url: dd.map((d) => d.url).join('$$$'),
    });
  }
  return items;
}

function normalizeItem(v) {
  return {
    vod_id: String(v.vod_id || ''),
    vod_name: v.vod_name || '',
    vod_pic: v.vod_pic || '',
    vod_remarks: v.vod_remarks || '',
    type_id: String(v.type_id || ''),
    type_name: v.type_name || '',
    vod_year: v.vod_year || '',
    vod_area: v.vod_area || '',
    vod_lang: v.vod_lang || '',
    vod_director: v.vod_director || '',
    vod_actor: v.vod_actor || '',
    vod_score: v.vod_score || '',
    vod_content: (v.vod_content || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
    vod_play_from: v.vod_play_from || '',
    vod_play_url: v.vod_play_url || '',
  };
}

function phpChallengeCookie(html) {
  if (!html || html.indexOf('__test') < 0) return '';
  const nums = [];
  const re = /toNumbers\("([0-9a-f]+)"\)/gi;
  let m;
  while ((m = re.exec(html))) nums.push(m[1]);
  if (nums.length < 3) return '';
  try {
    const dec = crypto.createDecipheriv('aes-128-cbc', Buffer.from(nums[0], 'hex'), Buffer.from(nums[1], 'hex'));
    dec.setAutoPadding(false);
    return Buffer.concat([dec.update(Buffer.from(nums[2], 'hex')), dec.final()]).toString('hex');
  } catch (e) { return ''; }
}

function looksPhpChallenge(text) {
  return !!(text && /slowAES|__test=/.test(text) && /toNumbers\(/.test(text));
}

async function phpCookieFor(origin, force) {
  const now = Date.now();
  const rec = _phpCookies[origin];
  if (!force && rec && rec.v && now - rec.at < PHP_COOKIE_TTL) return rec.v;
  let html = '';
  try { html = await fetchTextDirect(origin + '/', { timeout: 8000 }); } catch (e) { html = ''; }
  const v = phpChallengeCookie(html);
  if (v) _phpCookies[origin] = { v: v, at: now };
  return v || (rec && rec.v) || '';
}

async function phpFetchText(url, timeout) {
  const origin = originOf(url);
  let cookie = await phpCookieFor(origin, false);
  const once = (ck) => fetchTextDirect(url, {
    timeout: timeout || 8000,
    headers: ck ? { Cookie: '__test=' + ck } : {},
  });
  let text = '';
  try { text = await once(cookie); } catch (e) { text = ''; }
  if (looksPhpChallenge(text)) {
    cookie = await phpCookieFor(origin, true);
    try { text = await once(cookie); } catch (e) { text = ''; }
  }
  return looksPhpChallenge(text) ? '' : text;
}

async function fetchVodViaPhp(src, params, pro) {
  const ac = String(params.ac || 'list');
  const ids = String(params.ids || '');
  const batch = (ac === 'detail' || ac === 'videolist') && ids.indexOf(',') >= 0;
  const action = batch ? 'poster' : ((ac === 'detail' || ac === 'videolist') ? 'detail' : 'list');
  const q = new URLSearchParams({ action: action, src: src });
  if (pro) { q.set('mode', 'pro'); q.set('pwd', PRO_PWD); }
  if (params.t) q.set('t', params.t);
  if (params.pg) q.set('pg', params.pg);
  if (params.wd) q.set('wd', params.wd);
  if (params.ids) q.set('ids', params.ids);
  if (params.limit) q.set('limit', params.limit);
  for (const host of PHP_HOSTS) {
    try {
      const text = await phpFetchText(host + '/api.php?' + q.toString(), 8000);
      if (!text) continue;
      const data = JSON.parse(text);
      if (action === 'poster') {
        if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
        const list = [];
        for (const id of Object.keys(data)) {
          const pic = data[id];
          if (typeof pic === 'string' && pic) list.push(normalizeItem({ vod_id: id, vod_pic: pic }));
        }
        if (!list.length) continue;
        return { page: 1, pagecount: 1, limit: list.length, total: list.length, list };
      }
      if (action === 'detail') {
        if (data && Array.isArray(data.list) && data.list.length) {
          return { page: 1, pagecount: 1, limit: data.list.length, total: data.list.length, list: data.list.map(normalizeItem) };
        }
        const item = data && data.detail;
        if (!item) continue;
        return { page: 1, pagecount: 1, limit: 1, total: 1, list: [normalizeItem(item)] };
      }
      if (data && Array.isArray(data.list) && data.list.length) {
        return {
          page: +data.page || 1,
          pagecount: +data.pagecount || 1,
          limit: +data.limit || 20,
          total: +data.total || 0,
          list: data.list.map(normalizeItem),
        };
      }
    } catch (e) { /* 试下一个 */ }
  }
  return null;
}

function parseVodBody(s, text) {
  let items = [];
  let page = 1, pagecount = 1, limit = 20, total = 0;
  if (s.format === 'rss') {
    items = parseXmlList(text);
    const lm = text.match(/<list\s+([^>]*)>/);
    if (lm) {
      const a = Object.fromEntries([...(lm[1].match(/(\w+)="([^"]*)"/g) || [])].map((x) => {
        const mm = x.match(/(\w+)="([^"]*)"/); return [mm[1], mm[2]];
      }));
      page = +a.page || 1; pagecount = +a.pagecount || 1;
      limit = +a.pagesize || 20; total = +a.recordcount || 0;
    }
  } else {
    let data;
    try { data = JSON.parse(text); } catch (e) { throw new Error('采集站返回非 JSON'); }
    if (data.code !== 1 && data.code !== 200) throw new Error(data.msg || '采集站返回错误');
    items = (data.list || []).map(normalizeItem);
    page = +data.page || 1;
    pagecount = +data.pagecount || 1;
    limit = +data.limit || 20;
    total = +data.total || 0;
  }
  return { page, pagecount, limit, total, list: items.map(normalizeItem) };
}

async function fetchVod(src, params, sources = SOURCES) {
  const s = sources[src];
  if (!s) throw new Error('未知采集源');
  const phpTask = fetchVodViaPhp(src, params, sources === SOURCES_PRO);
  const directTask = (async () => {
    const q = new URLSearchParams(params);
    const url = s.api + (s.api.includes('?') ? '&' : '?') + q.toString();
    try {
      const text = await fetchTextChecked(url, s);
      if (!text || looksBrokenBody(text, s)) return null;
      return parseVodBody(s, text);
    } catch (e) { return null; }
  })();
  const v = await firstNonNull([directTask, phpTask]);
  if (v) return v;
  throw new Error('采集站连接失败');
}

// ---------- 播放地址解析 ----------
const DIRECT_MEDIA = /\.(m3u8|mp4|m4v|mkv|flv|webm|mov|avi|m3u8\?|mp4\?)(?:$|[?#])/i;
const resolveCache = new Map();

function isDirectMedia(u) {
  return DIRECT_MEDIA.test(u) || u.includes('.m3u8') || /\.m3u8\?/i.test(u);
}

async function resolvePlayUrl(rawUrl, refererHost) {
  if (resolveCache.has(rawUrl)) return resolveCache.get(rawUrl);
  const referer = refererHost || originOf(rawUrl);
  let resolved = null;
  if (isDirectMedia(rawUrl)) {
    resolved = { type: /\.m3u8/i.test(rawUrl) ? 'hls' : 'mp4', url: rawUrl };
  } else {
    // 解析页/接口：抓取并提取真实 m3u8 / mp4 地址
    let body = '';
    try {
      body = await fetchText(rawUrl, { referer, timeout: 15000 });
    } catch (e) { /* 忽略 */ }
    // JSON 解析口 {"url":"..."} 
    const jsonM = body.match(/"url"\s*:\s*"([^"]+\.(?:m3u8|mp4)[^"]*)"/i);
    if (jsonM) {
      resolved = { type: jsonM[1].includes('.m3u8') ? 'hls' : 'mp4', url: jsonM[1] };
    }
    if (!resolved) {
      const m3u8M = body.match(/https?:\/\/[^'"\s<>]+\.m3u8[^'"\s<>]*/i);
      if (m3u8M) resolved = { type: 'hls', url: m3u8M[0].trim() };
    }
    if (!resolved) {
      const relM = body.match(/(?:var|const|let)\s+\w+\s*=\s*['"]([^'"]+\.(?:m3u8|mp4)[^'"]*)/i);
      if (relM) {
        const u = relM[1].trim();
        resolved = { type: u.includes('.m3u8') ? 'hls' : 'mp4', url: /^https?:\/\//i.test(u) ? u : absUrl(rawUrl, u) };
      }
    }
    if (!resolved) {
      const mp4M = body.match(/https?:\/\/[^'"\s<>]+\.mp4[^'"\s<>]*/i);
      if (mp4M) resolved = { type: 'mp4', url: mp4M[0].trim() };
    }
    if (!resolved) {
      const jsonAlt = body.match(/"url"\s*:\s*"([^"]+)"/i);
      if (jsonAlt) resolved = { type: 'hls', url: jsonAlt[1] };
    }
    if (!resolved) {
      const anyM = body.match(/https?:\/\/[^'"\s<>]+\.m3u8[^'"\s<>]*/i) || body.match(/https?:\/\/[^'"\s<>]+\/hls\/[^'"\s<>]*/i);
      if (anyM) resolved = { type: 'hls', url: anyM[0].trim() };
    }
  }
  if (!resolved) {
    resolved = { type: 'hls', url: rawUrl }; // 兜底：直接把原地址当播放地址
  }
  if (resolved.url.startsWith('http')) {
    resolveCache.set(rawUrl, resolved);
    if (resolveCache.size > 800) resolveCache.delete(resolveCache.keys().next().value);
  }
  return resolved;
}

// ---------- 流媒体代理 ----------
// 直连与 CF 中转「对冲竞速」：直连先发，HEDGE_DELAY 内没拿到响应头就并行发起中转，
// 谁先返回有效响应头就用谁，另一路立即取消，取代「直连死等 2.5 秒再串行切中转」。
const MEDIA_HEDGE_DELAY = 600;

// 发起一路媒体请求：拿到有效响应头回调 onHead(pRes, req)，超时/失败回调 onFail(reason)。
// 返回 { abort }，竞速失败后用来释放这一路连接。
function openMediaLeg(url, headers, firstByteTimeout, onHead, onFail) {
  const u = new URL(url);
  const mod = u.protocol === 'https:' ? https : http;
  let req = null;
  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    try { req.destroy(); } catch (e) {}
    onFail('timeout');
  }, firstByteTimeout);
  try {
    req = mod.request(u, { headers, method: 'GET', agent: u.protocol === 'https:' ? agent : undefined }, (pRes) => {
      clearTimeout(timer);
      if (settled) { pRes.on('error', () => {}); try { pRes.resume(); pRes.destroy(); } catch (e) {} return; }
      settled = true;
      const sc = pRes.statusCode || 0;
      if (sc >= 400) {
        pRes.on('error', () => {});
        try { pRes.resume(); } catch (e) {}
        try { req.destroy(); } catch (e) {}
        onFail('status ' + sc);
        return;
      }
      onHead(pRes, req);
    });
    req.setTimeout(firstByteTimeout + 3000, () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req.destroy(); } catch (e) {}
      onFail('socket timeout');
    });
    req.on('error', () => { clearTimeout(timer); if (!settled) { settled = true; onFail('error'); } });
    req.end();
  } catch (e) {
    clearTimeout(timer);
    if (!settled) { settled = true; onFail('exception'); }
  }
  return {
    abort: () => {
      settled = true;
      clearTimeout(timer);
      try { req && req.destroy(); } catch (e) {}
    },
  };
}

// 把胜出的一路流式转发给客户端，并在无 Range 时写入分片缓存
function pumpMedia(res, pRes, req, cacheKey, range) {
  const respType = pRes.headers['content-type'] || 'application/octet-stream';
  res.statusCode = pRes.statusCode || 200;
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control']) {
    if (pRes.headers[h]) res.setHeader(h, pRes.headers[h]);
  }
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (pRes.statusCode === 304) { try { res.end(); } catch (e) {} return; }
  const wantCache = !range && pRes.statusCode === 200;
  const acc = wantCache ? [] : null;
  let accLen = 0;
  let finished = false;
  let idle = null;
  const stopIdle = () => { if (idle) { clearTimeout(idle); idle = null; } };
  const onIdle = () => { stopIdle(); try { pRes.destroy(); } catch (e) {} try { res.destroy(); } catch (e) {} };
  const armIdle = () => { if (idle) idle.refresh(); else idle = setTimeout(onIdle, MEDIA_IDLE_TIMEOUT); };
  res.on('finish', () => { finished = true; stopIdle(); });
  // res 出错（客户端断开后仍在写）必须有监听，否则未捕获异常会直接结束 Node 进程导致 App 闪退
  res.on('error', () => { stopIdle(); if (!finished) { try { pRes.destroy(); } catch (e) {} try { req.destroy(); } catch (e) {} } });
  // 客户端中断（拖动进度条/切集）时释放上游连接，避免耗尽 keep-alive 连接池
  res.on('close', () => { stopIdle(); if (!finished) { try { pRes.destroy(); } catch (e) {} try { req.destroy(); } catch (e) {} } });
  armIdle();
  pRes.on('data', (chunk) => {
    armIdle();
    if (acc) {
      if (accLen + chunk.length <= MEDIA_CACHE_MAX_ITEM) { acc.push(chunk); accLen += chunk.length; }
      else { acc.length = 0; accLen = -1; }  // 超限放弃缓存
    }
    if (!res.write(chunk)) pRes.pause();
  });
  res.on('drain', () => { try { pRes.resume(); } catch (e) {} });
  pRes.on('end', () => {
    stopIdle();
    if (acc && accLen > 0) { try { mediaCachePut(cacheKey, Buffer.concat(acc), respType); } catch (e) {} }
    try { res.end(); } catch (e) {}
  });
  pRes.on('error', () => { stopIdle(); try { res.destroy(); } catch (e) {} });
}

function proxyMedia(res, url, referer, extra) {
  const key = new URL(url).host;
  const range = extra && extra.Range;
  const cacheKey = url;
  // 无 Range 的整段分片才缓存（Range 部分内容不缓存，避免拼错位）
  if (!range) {
    const hit = mediaCacheGet(cacheKey);
    if (hit) { serveCachedMedia(res, hit); return; }
  }
  if (!isPublicHttpUrl(url)) { try { res.status(502).send('stream error'); } catch (e) {} return; }

  const headers = { 'User-Agent': UA, 'Accept': '*/*', 'Accept-Encoding': 'identity' };
  if (referer) headers['Referer'] = referer;
  if (range) headers['Range'] = range;
  const cands = relayUrlsFor(url, referer);

  let winner = 0;        // 0 未定 / 1 直连 / 2 中转
  let done = false;      // 已有胜出或已判定全部失败
  let directLeg = null;
  let relayLeg = null;
  let relayIdx = 0;
  let relayPending = false;
  let hedgeTimer = null;
  const relayDeadline = Date.now() + RELAY_TOTAL_BUDGET;  // 中转总预算从请求开始计时

  const stopHedge = () => { if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; } };
  const abortAll = () => {
    try { directLeg && directLeg.abort(); } catch (e) {}
    try { relayLeg && relayLeg.abort(); } catch (e) {}
  };
  const failAll = () => {
    if (winner || done) return;
    done = true;
    stopHedge();
    abortAll();
    try { res.status(502).send('stream error'); } catch (e) {}
  };
  const win = (kind, pRes, req, relayUrl) => {
    // 胜负已分后才到达的响应：直接丢弃，避免占用连接
    if (winner || done) { pRes.on('error', () => {}); try { pRes.resume(); pRes.destroy(); } catch (e) {} try { req.destroy(); } catch (e) {} return; }
    winner = kind;
    done = true;
    stopHedge();
    if (kind === 1) { markDirectOk(key); try { relayLeg && relayLeg.abort(); } catch (e) {} }
    else { if (relayUrl) markRelayOk(relayUrl); try { directLeg && directLeg.abort(); } catch (e) {} }
    pumpMedia(res, pRes, req, cacheKey, range);
  };

  const startRelay = () => {
    if (winner || done || relayPending) return;
    if (relayIdx >= cands.length || Date.now() >= relayDeadline) { failAll(); return; }
    relayPending = true;
    const cand = cands[relayIdx++];
    const hdr = { 'User-Agent': UA, 'Accept': '*/*' };
    if (range) hdr['Range'] = range;
    const budget = Math.max(2000, Math.min(RELAY_FIRST_BYTE_TIMEOUT, relayDeadline - Date.now()));
    relayLeg = openMediaLeg(cand.url, hdr, budget, (pRes, req) => {
      relayPending = false;
      win(2, pRes, req, cand.url);
    }, () => {
      relayPending = false;
      if (!winner && !done) startRelay();
    });
  };

  const startDirect = () => {
    directLeg = openMediaLeg(url, headers, MEDIA_FIRST_BYTE_TIMEOUT, (pRes, req) => {
      win(1, pRes, req);
    }, (reason) => {
      // 连接错误/HTTP 4xx 记为直连故障；纯超时不计，避免把「只是慢」的源整段拉黑
      if (reason !== 'timeout' && reason !== 'socket timeout') markDirectFail(key);
      if (!winner && !done) startRelay();
    });
  };

  // 客户端在胜负未分时断开（连续点快进/切集）：终止两路，避免继续回源
  res.on('close', () => {
    if (!winner && !done) { done = true; stopHedge(); abortAll(); }
  });

  if (directBlocked(key)) {
    startRelay();
  } else {
    startDirect();
    hedgeTimer = setTimeout(() => { hedgeTimer = null; if (!winner && !done) startRelay(); }, MEDIA_HEDGE_DELAY);
  }
}

async function proxyPlaylist(res, url, referer, depth = 0) {
  if (depth > 6) { res.status(502).send('playlist too deep'); return; }
  const key = originOf(url);
  let text = '';
  if (!directBlocked(key)) {
    try { text = await fetchText(url, { referer, timeout: DIRECT_TIMEOUT }); } catch (e) { text = ''; }
    if (text && /#EXTM3U|#EXTINF/.test(text)) markDirectOk(key);
    else { markDirectFail(key); text = ''; }
  }
  if (!text) text = await relayTextRaw(url, referer);
  if (!text) { res.status(502).send('playlist error'); return; }
  const proto = (u) => `/api/stream?u=${encodeURIComponent(u)}`;
  const out = text.split('\n').map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) {
      if (/^#EXT-X-(KEY|MAP|MEDIA):/.test(t) && /URI=/.test(t)) {
        return t.replace(/URI="([^"]+)"/g, (mm, uu) => `URI="${proto(absUrl(url, uu))}"`);
      }
      return line;
    }
    return proto(absUrl(url, t));
  }).join('\n');
  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.send(out);
}

// ---------- API 路由 ----------
const PRO_PWD = '666';
function proAuthed(q) { return q.mode !== 'pro' || q.pwd === PRO_PWD; }

// 远程配置在后台并行拉取，不阻塞任何 /api 请求：
// 首屏立即用当前源（磁盘缓存或内置源）出数据，远程就绪后前端轮询 /api/config 感知并刷新替换
app.use('/api', (req, res, next) => {
  if (REMOTE_CONFIG_URLS.length) refreshFromRemote(false).catch(() => {});
  next();
});

// 远程配置状态：前端据此判断何时用远程数据刷新已显示的列表
app.get('/api/config', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    ready: !!_remoteReady,
    version: CONFIG_VERSION,
    count: Object.keys(SOURCES).length,
    urls: REMOTE_CONFIG_URLS.length,
  });
});

app.get('/api/procheck', (req, res) => {
  if (req.query.pwd === PRO_PWD) res.json({ ok: true });
  else res.status(403).json({ ok: false });
});

app.get('/api/sources', (req, res) => {
  if (!proAuthed(req.query)) { res.status(403).json({ error: 'forbidden' }); return; }
  const SRC = req.query.mode === 'pro' ? SOURCES_PRO : SOURCES;
  res.set('Cache-Control', 'no-store');
  res.set('X-Remote-Ready', _remoteReady ? '1' : '0');
  res.set('X-Config-Version', String(CONFIG_VERSION));
  res.json(Object.entries(SRC).map(([key, v]) => ({ key, name: v.name, format: v.format, cats: v.cats || [], blockCats: v.blockCats || [] })));
});

app.get('/api/list', async (req, res) => {
  try {
    if (!proAuthed(req.query)) { res.status(403).json({ error: 'forbidden' }); return; }
    const SRC = req.query.mode === 'pro' ? SOURCES_PRO : SOURCES;
    let { src = 'liangzi', t = '', pg = 1, wd = '' } = req.query;
    if (!SRC[src]) src = Object.keys(SRC)[0] || 'liangzi';
    const data = await fetchVod(src, { ac: 'list', t, pg, wd, limit: 24 }, SRC);
    // 海报改由前端 /api/poster 懒加载补全，不再阻塞首屏返回
    res.json(data);
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// 懒加载海报：按源批量取详情，仅返回 id -> 海报图 的映射
app.get('/api/poster', async (req, res) => {
  if (!proAuthed(req.query)) { res.status(403).json({ error: 'forbidden' }); return; }
  const SRC = req.query.mode === 'pro' ? SOURCES_PRO : SOURCES;
  const key = String(req.query.src || '');
  const ids = String(req.query.ids || '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 60);
  const s = SRC[key];
  if (!s || !ids.length) { res.json({}); return; }
  try {
    const params = s.format === 'rss'
      ? { ac: 'videolist', ids: ids.join(','), pg: 1, limit: 50 }
      : { ac: 'detail', ids: ids.join(',') };
    const rich = await fetchVod(key, params, SRC);
    const out = {};
    for (const v of rich.list) { if (v.vod_pic) out[String(v.vod_id)] = v.vod_pic; }
    res.json(out);
  } catch (e) { res.json({}); }
});

app.get('/api/search', async (req, res) => {
  const { wd = '' } = req.query;
  if (!proAuthed(req.query)) { res.status(403).json({ error: 'forbidden' }); return; }
  if (!wd) { res.json({ list: [] }); return; }
  const SRC = req.query.mode === 'pro' ? SOURCES_PRO : SOURCES;
  const keys = Object.keys(SRC);
  const results = await Promise.allSettled(keys.map(async (key) => {
    try {
      const s = SRC[key];
      const data = await fetchVod(key, { ac: 'list', t: '', pg: 1, wd, limit: 12 }, SRC);
      // 海报改由前端 /api/poster 懒加载补全
      return data.list.map((v) => Object.assign(v, { src_key: key, src_name: s.name }));
    } catch (e) { return []; }
  }));
  const list = results.filter((r) => r.status === 'fulfilled').flatMap((r) => r.value);
  res.json({ list });
});

app.get('/api/detail', async (req, res) => {
  try {
    if (!proAuthed(req.query)) { res.status(403).json({ error: 'forbidden' }); return; }
    const { src = 'liangzi', ids } = req.query;
    if (!ids) { res.status(400).json({ error: 'missing ids' }); return; }
    const SRC = req.query.mode === 'pro' ? SOURCES_PRO : SOURCES;
    const src2 = SRC[src] ? src : (Object.keys(SRC)[0] || 'liangzi');
    const s = SRC[src2];
    const params = s && s.format === 'rss'
      ? { ac: 'videolist', ids, pg: 1, limit: 1 }
      : { ac: 'detail', ids };
    const data = await fetchVod(src2, params, SRC);
    res.json({ detail: data.list.find((x) => String(x.vod_id) === String(ids)) || data.list[0] || null });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

app.get('/api/resolve', async (req, res) => {
  try {
    const { u } = req.query;
    if (!u) { res.status(400).json({ error: 'missing url' }); return; }
    const r = await resolvePlayUrl(u);
    res.json(r);
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

app.get('/api/stream', async (req, res) => {
  const u = req.query.u;
  if (!u || !/^https?:\/\//i.test(u)) { res.status(400).send('bad url'); return; }
  const referer = originOf(u);
  try {
    if (/\.m3u8($|\?)/i.test(u)) {
      await proxyPlaylist(res, u, referer);
    } else {
      proxyMedia(res, u, referer, { Range: req.headers.range });
    }
  } catch (e) {
    try { res.status(502).send('stream failed'); } catch (e2) {}
  }
});

app.get('/api/img', async (req, res) => {
  const u = req.query.u;
  if (!u || !/^https?:\/\//i.test(u)) { res.status(400).send('bad url'); return; }
  proxyMedia(res, u, originOf(u));
});

// ---------- 云同步：转发到 CF 云端（/api/sync → 存 Cloudflare KV，避免清数据/换机丢失） ----------
const SYNC_BASES = RELAY_BASES.map((b) => b.replace(/\/api\/relay$/, '/api/sync'));
const SYNC_TIMEOUT = 8000;
let _syncPreferred = 0;

function orderedSyncBases() {
  if (_relayRanked && _relayRanked.length) {
    return _relayRanked.map((b) => b.replace(/\/api\/relay$/, '/api/sync'));
  }
  if (!_syncPreferred) return SYNC_BASES;
  return SYNC_BASES.slice(_syncPreferred).concat(SYNC_BASES.slice(0, _syncPreferred));
}

function readRawBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function proxySync(req, res) {
  const key = String(req.query.key || '').trim();
  if (!key || key.length < 4 || key.length > 64) { res.status(400).json({ error: 'bad-key', message: '同步码至少 4 位' }); return; }
  const mode = req.query.mode === 'pro' ? 'pro' : 'normal';
  const qs = '?key=' + encodeURIComponent(key) + '&mode=' + mode;
  let body = null;
  if (req.method === 'POST') {
    try { body = await readRawBody(req); } catch (e) { res.status(413).json({ error: 'body-too-large' }); return; }
    if (!body || !body.trim()) body = '{}';
  }
  await rankedRelayBases();
  for (const base of orderedSyncBases()) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SYNC_TIMEOUT);
    try {
      const r = await fetch(base + qs, {
        method: body === null ? 'GET' : 'POST',
        headers: body === null ? undefined : { 'Content-Type': 'application/json' },
        body: body === null ? undefined : body,
        signal: controller.signal,
      });
      clearTimeout(timer);
      const text = await r.text();
      if (r.ok) {
        const i = SYNC_BASES.indexOf(base);
        if (i > 0) _syncPreferred = i;
      }
      res.status(r.status).type('application/json').send(text);
      return;
    } catch (e) {
      clearTimeout(timer);
    }
  }
  res.status(502).json({ error: 'sync-upstream-failed', message: '云端同步服务不可用' });
}

app.get('/api/sync', async (req, res) => { await proxySync(req, res); });
app.post('/api/sync', async (req, res) => { await proxySync(req, res); });

// ---------- 静态资源 ----------
// /hls.js/hls.min.js 已改为 public/hls.js/hls.min.js 静态文件提供(不再依赖 node_modules/hls.js)
app.use(express.static(path.join(__dirname, 'public')));

// SPA 回退：非 API/非静态文件路径返回首页（支持 /aaa 高级模式）
app.use((req, res, next) => {
  if (req.method === 'GET' && !req.path.startsWith('/api/') && !req.path.startsWith('/hls.js')) {
    res.sendFile(path.join(__dirname, 'public/index.html'));
    return;
  }
  next();
});

// 播放过程中客户端断开、上游抖动都可能抛异常；一旦未捕获，nodejs-mobile 会让进程退出表现为闪退。
// 这里兜底吞掉并记录，保证服务不因单次异常整体挂掉。
process.on('uncaughtException', (e) => {
  try { console.error('uncaughtException:', (e && e.stack) || e); } catch (_) {}
});
process.on('unhandledRejection', (e) => {
  try { console.error('unhandledRejection:', (e && e.stack) || e); } catch (_) {}
});

// 启动先用上次成功的远程配置，再异步拉取最新（配置了 remoteConfigUrl 才生效）
loadRemoteCache();
startRemoteConfigRefresh();

// nodejs-mobile (Android) 只允许本机访问，桌面版照常监听所有网卡
const HOST = process.platform === 'android' ? '127.0.0.1' : undefined;
app.listen(PORT, HOST, () => {
  console.log(`VOD Box running at http://${HOST || 'localhost'}:${PORT}`);
  // 后台预热中转测速与 CF 优选 IP（不阻塞启动），让数据/播放/下载走最快线路
  setTimeout(() => { rankedRelayBases().catch(() => {}); }, 3000);
  setTimeout(() => { probeCfIps().catch(() => {}); }, 3500);
  // 定期复查：由 cfIpTtl 控制（高峰 3 分钟、平时 10 分钟），到点才真正全量重测
  setInterval(() => {
    probeCfIps(false).catch(() => {});
  }, 60 * 1000);
});
