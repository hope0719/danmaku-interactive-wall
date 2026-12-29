'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { WebSocketServer } = require('ws');
const config = require('./config');

const PORT = Number(process.env.PORT) || 3000;
// 图片功能总开关：默认读 config.js（false 关闭），也可用环境变量 ENABLE_IMAGE=true/false 覆盖
const IMAGE_ENABLED = process.env.ENABLE_IMAGE != null
  ? /^(1|true|yes)$/i.test(String(process.env.ENABLE_IMAGE).trim())
  : Boolean(config.IMAGE_ENABLED);
const PUBLIC_DIR = path.join(__dirname, 'public');
const VIEW_DIR = path.join(__dirname, 'views');
const FILTER_FILE = path.join(__dirname, 'filter.txt');
const KEY_FILE = path.join(__dirname, '.admin-key');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');

const MAX_LEN = 40;                 // 一句话字数上限
const HISTORY_LIMIT = 300;          // 内存与重连保留的最近条数
const CLOUD_LIMIT = 5000;           // 词云统计的最大文本数
const SEND_LIMIT = 30;              // 每个 IP 10 秒内最多发送条数（现场共用 WiFi 时出口 IP 相同，阈值放宽）
const SEND_WINDOW = 10 * 1000;
const MAX_BODY_BYTES = 12 * 1024 * 1024;  // 允许手机上传压缩后的 base64 图片（压缩后通常 100~400KB）
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 解码后的图片字节上限
const IMG_MAX_SIDE = 960;           // 上墙图片最长边（足够大屏清晰展示且滚动加载快）

const HUES = [188, 205, 268, 288, 320, 8, 28, 45, 96, 160];

/** @type {{id:number,text:string,image:string,nick:string,hue:number,ts:number}[]} */
const history = [];
// 词云用：保存本场全部非空弹幕原文（清屏时一并清空）
const allTexts = [];
const clients = new Set();
const hits = new Map();
let seq = 0;          // 消息唯一 ID（单调递增不复用）
let totalCount = 0;  // 本场累计上墙条数（清屏归零）
let blockedCount = 0;
let imageCount = 0;
let closed = false; // 停止后封场，不再接收新弹幕

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

/* ---------- 数据目录与持久化 ---------- */
try {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
} catch (err) {
  console.error('[存储] 创建上传目录失败：', err.message);
}

function persistNow() {
  try {
    const tmp = HISTORY_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ seq, totalCount, imageCount, history, allTexts }));
    fs.renameSync(tmp, HISTORY_FILE);
  } catch (err) {
    console.warn('[存储] 历史写入失败：', err.message);
  }
}

let persistTimer = null;
function schedulePersist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(persistNow, 400);
}

function loadHistory() {
  try {
    const saved = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    if (Array.isArray(saved.history)) {
      const list = saved.history.slice(-HISTORY_LIMIT);
      // 关闭图片开关时只恢复纯文字弹幕
      history.push(...(IMAGE_ENABLED ? list : list.filter((m) => !m.image)));
    }
    if (Array.isArray(saved.allTexts)) allTexts.push(...saved.allTexts.slice(-CLOUD_LIMIT));
    seq = Number(saved.seq) || history.reduce((m, x) => Math.max(m, x.id || 0), 0);
    totalCount = IMAGE_ENABLED && saved.totalCount != null ? Number(saved.totalCount) : history.length;
    imageCount = IMAGE_ENABLED ? (Number(saved.imageCount) || history.filter((m) => m.image).length) : 0;
    console.log(`[存储] 已恢复本场记录，本场 ${totalCount} 条`);
  } catch (err) {
    /* 首次运行无历史文件 */
  }
}

function removeImageFile(imagePath) {
  if (!imagePath || !imagePath.startsWith('/uploads/')) return;
  const name = path.basename(imagePath);
  fs.unlink(path.join(UPLOAD_DIR, name), () => {});
}

/* ---------- 图片处理（sharp 自动转正 + 压缩） ---------- */
const IMAGE_PREFIX_RE = /^data:image\/(jpeg|jpg|png|webp|gif|bmp);base64,/i;
let activeImageJobs = 0;

async function saveUploadedImage(rawImage, id) {
  // 仅在图片开关开启时才加载 sharp，纯文字默认模式不依赖原生图片模块
  const sharp = require('sharp');
  if (typeof rawImage !== 'string') throw new Error('图片格式不正确');
  const clean = rawImage.trim();
  const isDataUrl = clean.startsWith('data:');
  if (isDataUrl && !IMAGE_PREFIX_RE.test(clean)) {
    throw new Error('图片格式不支持，请上传 JPG/PNG 照片');
  }
  const b64 = isDataUrl ? clean.slice(clean.indexOf(',') + 1) : clean;
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length) throw new Error('图片为空');
  if (buf.length > MAX_IMAGE_BYTES) throw new Error('照片太大了，换一张试试');

  // 简单并发保护，避免现场多人同时上传时同时解码大图打满 CPU
  while (activeImageJobs >= 4) {
    await new Promise((r) => setTimeout(r, 40));
  }
  activeImageJobs += 1;
  try {
    const meta = await sharp(buf, { limitInputPixels: 50 * 1000 * 1000 }).metadata();
    if (!meta.width || !meta.height) throw new Error('无法识别这张照片，换一张试试');
    const name = `img_${id}_${crypto.randomBytes(4).toString('hex')}.jpg`;
    await sharp(buf, { limitInputPixels: 50 * 1000 * 1000 })
      .rotate() // 按手机 EXIF 方向自动转正
      .resize({ width: IMG_MAX_SIDE, height: IMG_MAX_SIDE, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 84, mozjpeg: true })
      .toFile(path.join(UPLOAD_DIR, name));
    return '/uploads/' + name;
  } catch (err) {
    if (err && err.message && err.message.indexOf('照片') >= 0) throw err;
    throw new Error('照片解析失败，换一张试试');
  } finally {
    activeImageJobs -= 1;
  }
}

function sendJSON(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function broadcast(message) {
  const payload = JSON.stringify({ type: 'danmaku', message });
  for (const ws of clients) {
    if (ws.readyState === 1) ws.send(payload);
  }
}

function broadcastControl(type, extra) {
  const payload = JSON.stringify(Object.assign({ type }, extra || {}));
  for (const ws of clients) {
    if (ws.readyState === 1) ws.send(payload);
  }
}

function clearScreen() {
  const oldImages = history.map((m) => m.image).filter(Boolean);
  history.length = 0;
  allTexts.length = 0;
  imageCount = 0;
  totalCount = 0;
  closed = false;
  persistNow();
  oldImages.forEach(removeImageFile);
  broadcastControl('clear');
}

function deleteMessage(id) {
  const idx = history.findIndex((m) => m.id === id);
  if (idx === -1) return false;
  const [removed] = history.splice(idx, 1);
  if (removed.image) {
    imageCount = Math.max(0, imageCount - 1);
    removeImageFile(removed.image);
  }
  totalCount = Math.max(0, totalCount - 1);
  if (removed.text) {
    const tIdx = allTexts.indexOf(removed.text);
    if (tIdx !== -1) allTexts.splice(tIdx, 1);
  }
  persistNow();
  broadcastControl('remove', { id, hadImage: Boolean(removed.image) });
  return true;
}

function pickHue() {
  return HUES[Math.floor(Math.random() * HUES.length)];
}

/* ---------- 敏感词拦截 ---------- */
let filterWords = [];

// 去掉空格、标点、符号并统一全角半角，防止「傻 逼」「傻·逼」绕过
function normalizeForMatch(str) {
  return String(str)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '');
}

function loadFilter() {
  try {
    const raw = fs.readFileSync(FILTER_FILE, 'utf8');
    filterWords = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
      .map(normalizeForMatch)
      .filter((word) => word.length >= 2);
    console.log(`[敏感词] 已加载 ${filterWords.length} 条`);
  } catch (err) {
    filterWords = [];
    console.warn('[敏感词] filter.txt 读取失败，当前不拦截：', err.message);
  }
}

function matchFilter(str) {
  if (!filterWords.length) return null;
  const s = normalizeForMatch(str);
  if (!s) return null;
  for (const word of filterWords) {
    if (s.includes(word)) return word;
  }
  return null;
}

/* ---------- 管理密钥 ---------- */
function loadAdminKey() {
  if (process.env.ADMIN_KEY) return process.env.ADMIN_KEY.trim();
  try {
    const saved = fs.readFileSync(KEY_FILE, 'utf8').trim();
    if (saved) return saved;
  } catch (err) {
    /* 首次运行，后面生成 */
  }
  const key = crypto.randomBytes(9).toString('hex');
  try {
    fs.writeFileSync(KEY_FILE, key, { mode: 0o600 });
  } catch (err) {
    console.warn('[管理] 密钥写入失败，本次仅内存有效：', err.message);
  }
  return key;
}

const ADMIN_KEY = loadAdminKey();

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function isAdmin(req, url) {
  const key = req.headers['x-admin-key'] || url.searchParams.get('key') || '';
  return Boolean(ADMIN_KEY) && safeEqual(key, ADMIN_KEY);
}

function normalizeText(raw) {
  return String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, MAX_LEN);
}

function clientIp(req) {
  const fwd = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function rateLimited(ip) {
  const now = Date.now();
  const rec = hits.get(ip);
  if (!rec || now > rec.reset) {
    hits.set(ip, { count: 1, reset: now + SEND_WINDOW });
    return false;
  }
  rec.count += 1;
  return rec.count > SEND_LIMIT;
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleSend(req, res) {
  const ip = clientIp(req);
  if (closed) {
    return sendJSON(res, 403, {
      ok: false,
      code: 'closed',
      error: '本场互动已结束，感谢参与',
    });
  }
  if (rateLimited(ip)) {
    return sendJSON(res, 429, { ok: false, error: '发得太快了，歇一秒再发' });
  }

  let payload = {};
  try {
    payload = JSON.parse(await readBody(req, IMAGE_ENABLED ? MAX_BODY_BYTES : 64 * 1024));
  } catch (err) {
    return sendJSON(res, 400, {
      ok: false,
      error: IMAGE_ENABLED ? '发送内容过大或格式有误，请换一张照片试试' : '发送内容过大或格式有误，请缩短后重试',
    });
  }

  const text = normalizeText(payload.text);
  const rawImg = IMAGE_ENABLED && typeof payload.image === 'string' ? payload.image.trim() : '';
  if (!IMAGE_ENABLED && payload.image) {
    return sendJSON(res, 400, { ok: false, code: 'image_disabled', error: '本场未开启照片上传功能' });
  }
  const hasImage = rawImg.length > 0;
  if (!text && !hasImage) {
    return sendJSON(res, 400, { ok: false, error: IMAGE_ENABLED ? '写一句话或选一张照片再发送吧' : '写一句话再发送吧' });
  }

  const nick = normalizeText(payload.nick).slice(0, 12);

  const hit = matchFilter(text) || matchFilter(nick);
  if (hit) {
    blockedCount += 1;
    console.log(`[拦截] ${ip} 命中敏感词：${hit}`);
    return sendJSON(res, 400, {
      ok: false,
      code: 'blocked',
      error: '这句话里有不适合上墙的词，换个说法试试',
    });
  }

  const id = ++seq;
  let imageUrl = '';
  if (hasImage) {
    try {
      imageUrl = await saveUploadedImage(rawImg, id);
    } catch (err) {
      return sendJSON(res, 400, { ok: false, error: err.message || '照片上传失败，再试一次' });
    }
  }

  const message = {
    id,
    text,
    image: imageUrl,
    nick,
    hue: pickHue(),
    ts: Date.now(),
  };

  history.push(message);
  if (history.length > HISTORY_LIMIT) history.shift();
  if (imageUrl) imageCount += 1;
  totalCount += 1;

  if (text) {
    allTexts.push(text);
    if (allTexts.length > CLOUD_LIMIT) allTexts.shift();
  }

  schedulePersist();
  broadcast(message);
  console.log(`[弹幕 #${message.id}] ${ip} ${nick ? nick + ': ' : ''}${imageUrl ? '[图片] ' : ''}${text}`);

  sendJSON(res, 200, { ok: true, id: message.id, message });
}

async function handleQr(req, res, query) {
  const data = (query.get('data') || '').slice(0, 512);
  if (!data) return sendJSON(res, 400, { ok: false, error: 'missing data' });
  try {
    const buf = await QRCode.toBuffer(data, {
      type: 'png',
      width: 640,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#0b1020ff', light: '#ffffffff' },
    });
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Cache-Control': 'public, max-age=300',
      'Content-Length': buf.length,
    });
    res.end(buf);
  } catch (err) {
    sendJSON(res, 500, { ok: false, error: 'qr failed' });
  }
}

function serveUpload(req, res, pathname) {
  if (!IMAGE_ENABLED) {
    res.writeHead(404).end('Not found');
    return;
  }
  const name = path.basename(pathname);
  if (!/^img_\d+_[a-f0-9]+\.jpg$/.test(name)) {
    res.writeHead(404).end('Not found');
    return;
  }
  const filePath = path.join(UPLOAD_DIR, name);
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404).end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Content-Length': st.size,
      'Cache-Control': 'public, max-age=86400, immutable',
      'X-Content-Type-Options': 'nosniff',
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

function serveStatic(req, res, pathname) {
  const map = { '/': 'screen.html', '/screen': 'screen.html', '/send': 'send.html' };
  let rel = map[pathname];
  if (!rel) rel = pathname.replace(/^\/+/, '');

  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }

  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  });
}

function serveAdmin(res) {
  fs.readFile(path.join(VIEW_DIR, 'admin.html'), (err, buf) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('admin page missing');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const { pathname } = url;

  try {
    if (req.method === 'POST' && pathname === '/api/send') return await handleSend(req, res);
    if (req.method === 'GET' && pathname === '/api/qr.png') return await handleQr(req, res, url.searchParams);
    if (req.method === 'GET' && pathname.startsWith('/uploads/')) return serveUpload(req, res, pathname);
    if (req.method === 'GET' && pathname === '/api/info') {
      return sendJSON(res, 200, {
        ok: true,
        imageEnabled: IMAGE_ENABLED,
        total: totalCount,
        closed,
        imageCount: IMAGE_ENABLED ? imageCount : 0,
        history: history.slice(-40),
        photos: IMAGE_ENABLED ? history.filter((m) => m.image).slice(-120) : [],
      });
    }
    if (req.method === 'GET' && pathname === '/api/photos') {
      return sendJSON(res, 200, {
        ok: true,
        photos: IMAGE_ENABLED ? history.filter((m) => m.image).slice(-120) : [],
      });
    }
    if (req.method === 'GET' && pathname === '/api/cloud') {
      return sendJSON(res, 200, { ok: true, total: allTexts.length, texts: allTexts });
    }
    if (req.method === 'POST' && pathname === '/api/close') {
      if (!closed) {
        closed = true;
        broadcastControl('closed');
        console.log('[停止] 已封场，暂停接收新弹幕');
      }
      return sendJSON(res, 200, { ok: true, closed: true });
    }
    if (req.method === 'POST' && pathname === '/api/open') {
      if (closed) {
        closed = false;
        broadcastControl('open');
        console.log('[停止] 已恢复接收弹幕');
      }
      return sendJSON(res, 200, { ok: true, closed: false });
    }

    if (
      pathname === '/admin' ||
      pathname === '/api/stats' ||
      pathname === '/api/clear' ||
      pathname === '/api/delete' ||
      pathname === '/api/admin/recent'
    ) {
      if (!isAdmin(req, url)) {
        if (pathname.startsWith('/api/')) {
          return sendJSON(res, 403, { ok: false, error: '管理密钥不正确' });
        }
        res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end('<meta charset="utf-8"><body style="background:#05070f;color:#aab;font-family:system-ui;display:grid;place-content:center;height:100vh"><div>需要管理密钥<br><small>请使用启动时终端里打印的管理地址</small></div></body>');
      }
      if (pathname === '/admin') return serveAdmin(res);
      if (pathname === '/api/stats') {
        return sendJSON(res, 200, {
          ok: true,
          imageEnabled: IMAGE_ENABLED,
          total: totalCount,
          blocked: blockedCount,
          imageCount: IMAGE_ENABLED ? imageCount : 0,
          words: filterWords.length,
          screens: clients.size,
        });
      }
      if (pathname === '/api/admin/recent') {
        return sendJSON(res, 200, { ok: true, items: history.slice(-60).reverse() });
      }
      if (req.method === 'POST' && pathname === '/api/clear') {
        clearScreen();
        console.log('[管理] 已清屏并清理本场照片文件');
        return sendJSON(res, 200, { ok: true });
      }
      if (req.method === 'POST' && pathname === '/api/delete') {
        const payload = JSON.parse((await readBody(req, 4096)) || '{}');
        const id = Number(payload.id);
        if (!id) return sendJSON(res, 400, { ok: false, error: '缺少 id' });
        const done = deleteMessage(id);
        return sendJSON(res, done ? 200 : 404, { ok: done, error: done ? undefined : '该内容已不存在' });
      }
      return sendJSON(res, 405, { ok: false, error: 'method not allowed' });
    }

    if (req.method === 'GET' && pathname === '/favicon.ico') {
      res.writeHead(204).end();
      return;
    }
    if (req.method === 'GET') return serveStatic(req, res, pathname);

    sendJSON(res, 405, { ok: false, error: 'method not allowed' });
  } catch (err) {
    console.error(err);
    sendJSON(res, 500, { ok: false, error: 'server error' });
  }
});

/* ---------- WebSocket 实时推送（大屏与手机共用） ---------- */
const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('error', () => {});
  ws.on('close', () => clients.delete(ws));

  clients.add(ws);
  // 新连上的大屏补发最近几条，刷新后不至于空场；图片开关开启时才下发照片列表
  ws.send(JSON.stringify({
    type: 'init',
    imageEnabled: IMAGE_ENABLED,
    total: totalCount,
    imageCount: IMAGE_ENABLED ? imageCount : 0,
    closed,
    history: history.slice(-24),
    photos: IMAGE_ENABLED ? history.filter((m) => m.image).slice(-60) : [],
  }));
});

setInterval(() => {
  for (const ws of clients) {
    if (ws.isAlive === false) {
      clients.delete(ws);
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

function localAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) out.push(net.address);
    }
  }
  return out;
}

loadHistory();
loadFilter();
fs.watchFile(FILTER_FILE, { interval: 1000 }, loadFilter);

server.listen(PORT, '0.0.0.0', () => {
  console.log('');
  console.log(IMAGE_ENABLED ? '  弹幕 · 照片互动墙已启动' : '  弹幕互动墙已启动（纯文字模式）');
  console.log(`  大屏地址  http://localhost:${PORT}`);
  for (const ip of localAddresses()) {
    console.log(`  局域网    http://${ip}:${PORT}   （同一 WiFi 的手机可扫码）`);
  }
  console.log(`  管理台    http://localhost:${PORT}/admin?key=${ADMIN_KEY}`);
  console.log(`  图片功能  ${IMAGE_ENABLED ? '已开启（config.js 的 IMAGE_ENABLED = true）' : '默认关闭。开启：改 config.js 里 IMAGE_ENABLED: true 后重启'}`);
  console.log('');
  console.log('  跨网络公网访问：再开一个终端执行  ./start.sh');
  console.log('  管理台密钥保存在 .admin-key，也可用环境变量 ADMIN_KEY 覆盖。');
  console.log('  敏感词在 filter.txt 里改，保存即生效。');
  console.log('');
});
