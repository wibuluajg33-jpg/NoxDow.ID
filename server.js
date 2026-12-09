'use strict';
/**
 * SaveClip - server pengunduh video/foto dari link.
 * Hanya memakai modul bawaan Node.js (butuh Node 18+), tanpa npm install.
 * Membutuhkan yt-dlp (wajib) dan ffmpeg (untuk gabung video+audio & MP3) di server.
 */
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const { Readable } = require('stream');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT) || 3000;
const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';
const COOKIES = process.env.YTDLP_COOKIES || ''; // opsional: file cookies.txt
const TRUST_PROXY = !!process.env.TRUST_PROXY;
const MAX_JOBS = 3;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// Hanya platform ini yang diterima (mencegah server dipakai untuk hal lain).
const ALLOWED = [
  /(^|\.)tiktok\.com$/,
  /(^|\.)instagram\.com$/,
  /(^|\.)pinterest\.[a-z.]+$/,
  /^pin\.it$/,
  /(^|\.)youtube\.com$/,
  /^youtu\.be$/,
  /(^|\.)facebook\.com$/,
  /^fb\.watch$/,
  /(^|\.)fb\.com$/,
];
const allowedHost = (h) => ALLOWED.some((r) => r.test(String(h).toLowerCase()));

function parseTarget(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    if (!/^https?:$/.test(u.protocol)) return null;
    if (!allowedHost(u.hostname)) return null;
    return u.toString();
  } catch {
    return null;
  }
}

// URL gambar hasil temuan server: wajib publik (bukan IP/localhost).
function safeRemote(raw) {
  try {
    const u = new URL(raw);
    if (!/^https?:$/.test(u.protocol)) return null;
    const h = u.hostname.toLowerCase();
    if (h === 'localhost' || net.isIP(h) !== 0 || h.endsWith('.local') || h.endsWith('.internal')) return null;
    return u.toString();
  } catch {
    return null;
  }
}

// ---------- utilitas ----------
const hits = new Map();
function limited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < 60000);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > 20; // 20 request / menit / IP
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of hits) if (!v.some((t) => now - t < 60000)) hits.delete(k);
  for (const [k, v] of media) if (v.exp < now) media.delete(k);
}, 60000).unref();

const media = new Map(); // id -> { url, exp }

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req, limit = 10 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function runYtdlp(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const full = [...(COOKIES ? ['--cookies', COOKIES] : []), ...args];
    const p = spawn(YTDLP, full, { stdio: ['ignore', 'pipe', 'pipe'] }); // tanpa shell
    let out = '';
    let err = '';
    const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.stdout.on('data', (d) => {
      if (out.length < 20e6) out += d;
    });
    p.stderr.on('data', (d) => {
      if (err.length < 20000) err += d;
    });
    p.on('error', (e) => {
      clearTimeout(t);
      reject(e);
    });
    p.on('close', (code) => {
      clearTimeout(t);
      resolve({ code, stdout: out, stderr: err });
    });
  });
}

const decodeEntities = (s) =>
  s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

// Cadangan untuk postingan foto: ambil gambar utama dari meta og:image.
async function imageFallback(url) {
  try {
    const r = await fetch(url, {
      headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9' },
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok || !parseTarget(r.url)) return null;
    const html = (await r.text()).slice(0, 500000);
    const m =
      html.match(/<meta[^>]+(?:property|name)=["']og:image["'][^>]*content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']og:image["']/i);
    if (!m) return null;
    let img = decodeEntities(m[1]);
    if (/pinimg\.com/.test(img)) img = img.replace(/\/\d+x(?:\d+)?\//, '/originals/');
    img = safeRemote(img);
    if (!img) return null;
    const t = html.match(/<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']*)["']/i);
    const id = crypto.randomBytes(12).toString('hex');
    media.set(id, { url: img, exp: Date.now() + 10 * 60000 });
    return { type: 'image', id, title: t ? decodeEntities(t[1]) : 'Foto', thumbnail: `/api/image?id=${id}&inline=1` };
  } catch {
    return null;
  }
}

// ---------- handler ----------
async function handleInfo(body, res) {
  const url = parseTarget(body.url);
  if (!url) return send(res, 400, { error: 'Link tidak valid atau platform belum didukung.' });
  try {
    const r = await runYtdlp(['-J', '--no-playlist', '--no-warnings', '--', url], 60000);
    if (r.code === 0) {
      const info = JSON.parse(r.stdout);
      const heights = [
        ...new Set((info.formats || []).filter((f) => f.vcodec && f.vcodec !== 'none' && f.height >= 144).map((f) => f.height)),
      ].sort((a, b) => b - a);
      if (heights.length) {
        return send(res, 200, {
          type: 'video',
          title: info.title || 'Video',
          thumbnail: info.thumbnail || '',
          duration: info.duration || 0,
          uploader: info.uploader || '',
          heights,
        });
      }
    }
    const img = await imageFallback(url);
    if (img) return send(res, 200, img);
    const last = (r.stderr || '').trim().split('\n').pop() || '';
    return send(res, 422, {
      error: 'Media tidak ditemukan. Pastikan postingan bersifat publik dan linknya benar.',
      detail: last.slice(0, 200),
    });
  } catch (e) {
    if (e.code === 'ENOENT') return send(res, 500, { error: 'yt-dlp belum terpasang di server.' });
    return send(res, 500, { error: 'Terjadi kesalahan saat membaca link.' });
  }
}

let jobs = 0;
async function handleDownload(q, res) {
  const url = parseTarget(q.get('url'));
  if (!url) return send(res, 400, { error: 'Link tidak valid.' });
  const kind = q.get('kind') === 'audio' ? 'audio' : 'video';
  const h = parseInt(q.get('q'), 10);
  if (jobs >= MAX_JOBS) return send(res, 429, { error: 'Server sedang sibuk, coba lagi sebentar.' });
  jobs++;
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-'));
  const cleanup = () => fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  try {
    const args = ['--no-playlist', '--no-warnings', '--max-filesize', '500M', '-o', path.join(dir, 'media.%(ext)s')];
    if (kind === 'audio') {
      args.push('-x', '--audio-format', 'mp3', '--audio-quality', '0');
    } else {
      const cap = Number.isInteger(h) && h >= 144 && h <= 4320 ? `[height<=${h}]` : '';
      args.push('-f', `bv*${cap}+ba/b${cap}/b`, '--merge-output-format', 'mp4');
    }
    args.push('--', url);
    const r = await runYtdlp(args, 300000);
    const files = await fsp.readdir(dir);
    const f = files.find((n) => n.startsWith('media.') && !n.endsWith('.part') && !n.endsWith('.ytdl'));
    if (r.code !== 0 || !f) {
      await cleanup();
      return send(res, 502, { error: 'Gagal mengunduh media. Coba kualitas lain atau ulangi nanti.' });
    }
    const file = path.join(dir, f);
    const stat = await fsp.stat(file);
    const ext = (path.extname(f).slice(1) || 'mp4').toLowerCase();
    const MIME = { mp4: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska', mp3: 'audio/mpeg', m4a: 'audio/mp4' };
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Content-Disposition': `attachment; filename="${kind}-${Date.now()}.${ext}"`,
    });
    res.on('close', cleanup);
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    await cleanup();
    if (!res.headersSent)
      send(res, 500, { error: e.code === 'ENOENT' ? 'yt-dlp belum terpasang di server.' : 'Terjadi kesalahan di server.' });
  } finally {
    jobs--;
  }
}

async function handleImage(q, res) {
  const item = media.get(q.get('id') || '');
  if (!item || item.exp < Date.now()) return send(res, 404, { error: 'Link kedaluwarsa, silakan cari ulang.' });
  try {
    const r = await fetch(item.url, { headers: { 'user-agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(30000) });
    const type = (r.headers.get('content-type') || '').split(';')[0];
    const len = Number(r.headers.get('content-length') || 0);
    if (!r.ok || !type.startsWith('image/') || len > 30e6 || !r.body) return send(res, 502, { error: 'Gagal mengambil gambar.' });
    const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }[type] || 'jpg';
    const headers = { 'Content-Type': type, 'Cache-Control': 'private, max-age=600' };
    if (!q.get('inline')) headers['Content-Disposition'] = `attachment; filename="foto-${Date.now()}.${ext}"`;
    res.writeHead(200, headers);
    Readable.fromWeb(r.body).pipe(res);
  } catch {
    if (!res.headersSent) send(res, 502, { error: 'Gagal mengambil gambar.' });
  }
}

const INDEX = path.join(__dirname, 'index.html');

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  const ip = (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?';
  const u = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
      const html = await fsp.readFile(INDEX);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }
    if (u.pathname.startsWith('/api/')) {
      if (limited(ip)) return send(res, 429, { error: 'Terlalu banyak permintaan. Tunggu sebentar.' });
      if (req.method === 'POST' && u.pathname === '/api/info') {
        let body = {};
        try {
          body = JSON.parse(await readBody(req));
        } catch {
          return send(res, 400, { error: 'Permintaan tidak valid.' });
        }
        return handleInfo(body, res);
      }
      if (req.method === 'GET' && u.pathname === '/api/download') return handleDownload(u.searchParams, res);
      if (req.method === 'GET' && u.pathname === '/api/image') return handleImage(u.searchParams, res);
    }
    send(res, 404, { error: 'Tidak ditemukan.' });
  } catch {
    if (!res.headersSent) send(res, 500, { error: 'Kesalahan server.' });
  }
});

server.listen(PORT, () => console.log(`SaveClip berjalan di http://localhost:${PORT}`));
