/**
 * chardata-editor.mjs —— 角色数据可视化编辑器的本地服务器
 *
 * 双击 tools/edit-chardata.bat 会启动它并打开浏览器面板。
 * 只监听 127.0.0.1，不对外网开放。纯 Node 内置模块，无需安装依赖。
 *
 * API:
 *   GET  /api/data          读取 js/chardata.js，解析成 JSON 数组返回
 *   POST /api/data          把 JSON 数组按原格式写回 js/chardata.js（写前自动备份）
 *   GET  /api/img?p=<path>  提供角色图片（供面板预览）
 *   GET  /api/status        返回 git 状态与最近提交
 *   POST /api/commit        执行 git add / commit / push（可指定 message）
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
import { execFileSync, exec } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_FILE = path.join(ROOT, 'js', 'chardata.js');
const BAK_FILE = path.join(ROOT, 'js', 'chardata.js.bak');
const HTML_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'chardata-editor.html');
const PORT = Number(process.env.CHARDATA_EDITOR_PORT || 8765);
const UPLOAD_DIR = path.join(ROOT, 'imgs', 'chars', 'upload');
const MAX_UPLOAD = 8 * 1024 * 1024;
const MIME_EXT = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg',
  'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp',
};

// chardata.js 的字段顺序，写回时严格保持，避免产生无意义的 diff
const FIELDS = ['img', 'film', 'charname', 'chardetails', 'saga', 'appraise', 'situation', 'feelings'];

// ---------- 解析：const data = [...]; -> 数组 ----------
function parseChardata(src) {
  const m = src.match(/const\s+data\s*=\s*(\[[\s\S]*\])\s*;?\s*$/);
  if (!m) throw new Error('chardata.js 里找不到 const data = [...] 结构');
  let data;
  try {
    data = vm.runInNewContext('(' + m[1] + ')', Object.create(null), { timeout: 3000 });
  } catch (e) {
    throw new Error('解析 chardata.js 失败：' + e.message);
  }
  if (!Array.isArray(data)) throw new Error('data 不是数组');
  return data.map(row => {
    const out = {};
    for (const f of FIELDS) out[f] = row[f] == null ? '' : String(row[f]);
    return out;
  });
}

// ---------- 序列化：数组 -> 原格式（tab 缩进 / 单引号 / 字段顺序固定） ----------
function esc(s) {
  return String(s ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '')
    .replace(/\n/g, '\\n');
}
function serializeChardata(data, eol = '\n', trailing = true) {
  const lines = [];
  data.forEach((item, idx) => {
    lines.push(idx === 0 ? 'const data = [{' : '\t{');
    FIELDS.forEach((f, fi) => {
      const comma = fi < FIELDS.length - 1 ? ',' : '';
      lines.push(`\t\t${f}: '${esc(item[f])}'${comma}`);
    });
    lines.push(idx < data.length - 1 ? '\t},' : '\t}');
  });
  lines.push('];');
  return lines.join(eol) + (trailing ? eol : '');
}

// ---------- git 辅助 ----------
function git(args, useProxy) {
  const cfg = useProxy
    ? ['-c', 'http.proxy=http://127.0.0.1:7890', '-c', 'https.proxy=http://127.0.0.1:7890']
    : [];
  return execFileSync('git', [...cfg, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new Error('请求体不是合法 JSON：' + e.message)); }
    });
    req.on('error', reject);
  });
}

// 从 dataURL 解析图片并写入本地上传目录，返回给 img 字段用的相对路径
function saveUpload(dataUrl) {
  const m = /^data:(image\/(?:png|jpeg|jpg|gif|webp|bmp));base64,([\s\S]+)$/.exec(String(dataUrl || ''));
  if (!m) throw new Error('不是支持的图片格式（PNG / JPG / GIF / WebP / BMP）');
  const ext = MIME_EXT[m[1].toLowerCase()];
  if (!ext) throw new Error('不支持的图片格式：' + m[1]);
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length) throw new Error('图片内容为空');
  if (buf.length > MAX_UPLOAD) throw new Error('图片超过 8MB，请压缩后再上传');
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const fname = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}.${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, fname), buf);
  return { path: `../imgs/chars/upload/${fname}`, bytes: buf.length };
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    // 允许 file:// 页面探测本服务，便于误双击 html 时自动跳转
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

// ---------- 图片路径：面板里是 ../imgs/chars/...，实际在项目根 ----------
function resolveImage(p) {
  let rel = decodeURIComponent(String(p || ''));
  rel = rel.replace(/^(\.\.\/)+/, ''); // 去掉 ../ 前缀
  const full = path.resolve(ROOT, rel);
  if (!full.startsWith(ROOT)) return null; // 防目录穿越
  return full;
}

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml' };

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    const route = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      res.end();
      return;
    }

    if (route === '/' || route === '/index.html') {
      const html = fs.readFileSync(HTML_FILE);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (route === '/api/data' && req.method === 'GET') {
      const src = fs.readFileSync(DATA_FILE, 'utf8');
      const data = parseChardata(src);
      json(res, 200, { ok: true, count: data.length, data });
      return;
    }

    if (route === '/api/data' && req.method === 'POST') {
      const body = await readBody(req);
      if (!Array.isArray(body.data)) throw new Error('data 必须是数组');
      // 沿用原文件的换行风格（CRLF/LF）和末尾换行，保证未改动部分字节无损
      const oldSrc = fs.readFileSync(DATA_FILE, 'utf8');
      const eol = oldSrc.includes('\r\n') ? '\r\n' : '\n';
      const trailing = /\r?\n\s*$/.test(oldSrc);
      const text = serializeChardata(body.data, eol, trailing);
      // 写前备份原文件
      fs.copyFileSync(DATA_FILE, BAK_FILE);
      fs.writeFileSync(DATA_FILE, text, 'utf8');
      // 回读校验，确保写回的文件能被再次正确解析
      const check = parseChardata(fs.readFileSync(DATA_FILE, 'utf8'));
      if (check.length !== body.data.length) throw new Error('写回校验失败，请从备份恢复');
      json(res, 200, { ok: true, count: check.length, backedUp: true });
      return;
    }

    if (route === '/api/upload' && req.method === 'POST') {
      const body = await readBody(req);
      const result = saveUpload(body.data);
      json(res, 200, { ok: true, ...result });
      return;
    }

    if (route === '/api/img' && req.method === 'GET') {
      const full = resolveImage(url.searchParams.get('p'));
      if (!full || !fs.existsSync(full)) { res.writeHead(404); res.end('not found'); return; }
      const ext = path.extname(full).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      fs.createReadStream(full).pipe(res);
      return;
    }

    if (route === '/api/status' && req.method === 'GET') {
      let branch = '', last = '', dirty = '';
      try { branch = git(['rev-parse', '--abbrev-ref', 'HEAD']).trim(); } catch {}
      try { last = git(['log', '-1', '--format=%h %s']).trim(); } catch {}
      try { dirty = git(['status', '--short']).trim(); } catch {}
      json(res, 200, { ok: true, branch, last, dirty });
      return;
    }

    if (route === '/api/commit' && req.method === 'POST') {
      const body = await readBody(req);
      const message = String(body.message || 'chore: update chardata via editor');
      const steps = [];
      git(['add', 'js/chardata.js']);
      // 上传的新图片也一起纳入提交（目录不存在时 git 会报错，忽略即可）
      try { git(['add', '-A', 'imgs/chars/upload']); } catch {}
      steps.push('git add 完成');
      try {
        git(['commit', '-m', message]);
        steps.push('git commit 完成');
      } catch (e) {
        const msg = String(e.stderr || e.message || '');
        if (/nothing to commit/i.test(msg)) {
          json(res, 200, { ok: true, pushed: false, steps: [...steps, '没有改动需要提交'] });
          return;
        }
        throw e;
      }
      // 先直连 / 默认代理试一次，失败再用 Clash 7890 兜底
      let pushed = false, pushNote = '';
      try {
        git(['push', 'origin', 'main']);
        pushed = true;
        pushNote = 'push 成功（默认通道）';
      } catch (e1) {
        try {
          git(['push', 'origin', 'main'], true);
          pushed = true;
          pushNote = 'push 成功（Clash 7890 通道）';
        } catch (e2) {
          pushNote = 'push 失败：' + String(e2.stderr || e2.message || '').split('\n').slice(-2).join(' ');
        }
      }
      steps.push(pushNote);
      json(res, pushed ? 200 : 207, { ok: pushed, pushed, steps });
      return;
    }

    json(res, 404, { ok: false, error: '未知接口 ' + route });
  } catch (e) {
    json(res, 500, { ok: false, error: e.message || String(e) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  const url = 'http://127.0.0.1:' + PORT + '/';
  console.log('角色数据编辑器已启动');
  console.log('浏览器地址： ' + url);
  console.log('数据文件： ' + DATA_FILE);
  console.log('按 Ctrl+C 关闭');
  // 服务确认监听后再打开浏览器，避免打开过早显示连接失败
  if (!process.env.NO_BROWSER) {
    const cmd = process.platform === 'win32' ? `cmd /c start "" "${url}"`
      : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
    exec(cmd, () => {});
  }
});
