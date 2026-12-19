/**
 * 角色数据在线编辑器 —— 带 GitHub OAuth 登录的服务端
 *
 * 设计要点：
 *  - 编辑者用「自己的 GitHub 账号」登录；服务端用他的 token 读写仓库。
 *  - 只有对该仓库有写权限（push）的协作者能保存；其他人登录后可看但不能改。
 *  - 未登录用户也能看数据（公开仓库，服务端匿名读取）。
 *  - 无第三方依赖，纯 Node 内置模块；只监听一个端口，可直接发布。
 *
 * 环境变量优先于 config.json：CLIENT_ID / CLIENT_SECRET / SESSION_SECRET / PORT
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseChardata, serializeChardata, detectStyle } from './chardata-fmt.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8')); } catch {}

const CLIENT_ID = process.env.CLIENT_ID || cfg.CLIENT_ID || '';
const CLIENT_SECRET = process.env.CLIENT_SECRET || cfg.CLIENT_SECRET || '';
const OWNER = cfg.OWNER || 'RaccoonH397';
const REPO = cfg.REPO || 'dragon-ball-film-web';
const BRANCH = cfg.BRANCH || 'main';
const DATA_FILE = cfg.DATA_FILE || 'js/chardata.js';
const SESSION_SECRET = process.env.SESSION_SECRET || cfg.SESSION_SECRET || 'dev-only-secret-change-me';
// 部署在反向代理后面时，内部 Host 可能是 127.0.0.1；显式配置对外域名可保证 OAuth 回调正确。
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || cfg.PUBLIC_BASE_URL || '';
const PORT = Number(process.env.PORT || 3000);
const HTML_FILE = path.join(DIR, 'public', 'index.html');
const RAW_BASE = `https://raw.githubusercontent.com/${OWNER}/${REPO}/${BRANCH}/`;
const API = 'https://api.github.com';
const WEEK = 7 * 24 * 3600 * 1000;
// 上传目录：图片进仓库，网站与编辑器都能直接引用，不依赖本地文件
const UPLOAD_DIR = 'imgs/chars/upload';
const MAX_UPLOAD = 8 * 1024 * 1024; // 8MB
const MIME_EXT = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg',
  'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp',
};

// ---------- 工具 ----------
function baseUrl(req) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL.replace(/\/+$/, '');
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost').split(',')[0].trim();
  return `${proto}://${host}`;
}

async function gh(url, token, opts = {}) {
  const headers = {
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'dbf-chardata-editor',
    ...(opts.headers || {}),
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(url, { ...opts, headers });
}

function sign(obj) {
  const body = Buffer.from(JSON.stringify(obj)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  return body + '.' + sig;
}
function verify(str) {
  if (!str) return null;
  const [body, sig] = String(str).split('.');
  if (!body || !sig) return null;
  const expect = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  if (sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  try {
    const obj = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (obj.exp && Date.now() > obj.exp) return null;
    return obj;
  } catch { return null; }
}
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function secureFlag(req) {
  return String(req.headers['x-forwarded-proto'] || '').includes('https') ? '; Secure' : '';
}
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}
function html(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(body);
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

// 从 dataURL 解析图片，返回 { buf, ext }，失败抛错
function parseImage(dataUrl) {
  const m = /^data:(image\/(?:png|jpeg|jpg|gif|webp|bmp));base64,([\s\S]+)$/.exec(String(dataUrl || ''));
  if (!m) throw new Error('不是支持的图片格式（PNG / JPG / GIF / WebP / BMP）');
  const ext = MIME_EXT[m[1].toLowerCase()];
  if (!ext) throw new Error('不支持的图片格式：' + m[1]);
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length) throw new Error('图片内容为空');
  if (buf.length > MAX_UPLOAD) throw new Error('图片超过 8MB，请压缩后再上传');
  return { buf, ext };
}

// 用某个 token 判断当前用户的写权限（仅用于登录时显示 UI，不用于拦截写入）
// 注意：非 200 响应（限流/网络故障）之前被静默当成“无权限”，会造成误判，这里改为记录原因
async function canPush(token) {
  if (!token) return false;
  const r = await gh(`${API}/repos/${OWNER}/${REPO}`, token);
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    console.error(`[canPush] 权限查询失败 HTTP ${r.status}：${t.slice(0, 160)}`);
    return false;
  }
  const info = await r.json();
  return !!(info.permissions && info.permissions.push);
}

// 读取 chardata.js（有 token 用 token，没有则匿名）
async function readData(token) {
  const r = await gh(`${API}/repos/${OWNER}/${REPO}/contents/${DATA_FILE}?ref=${encodeURIComponent(BRANCH)}`, token);
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error(`读取失败（HTTP ${r.status}）${t ? '：' + t.slice(0, 160) : ''}`);
  }
  const j = await r.json();
  const text = Buffer.from(j.content, 'base64').toString('utf8');
  return { text, sha: j.sha, data: parseChardata(text) };
}

// 提交更新：先拿 sha，再 PUT
async function writeData(token, data, message) {
  const cur = await readData(token);
  const style = detectStyle(cur.text);
  const content = serializeChardata(data, style.eol, style.trailing);
  const r = await gh(`${API}/repos/${OWNER}/${REPO}/contents/${DATA_FILE}`, token, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: message || 'chore: 通过在线编辑器更新角色数据',
      content: Buffer.from(content, 'utf8').toString('base64'),
      sha: cur.sha,
      branch: BRANCH,
    }),
  });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error(`提交失败（HTTP ${r.status}）${t ? '：' + t.slice(0, 200) : ''}`);
  }
  const j = await r.json();
  return { count: data.length, commit: j.commit && j.commit.sha ? j.commit.sha.slice(0, 7) : '' };
}

// ---------- 路由 ----------
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, baseUrl(req));
    const route = url.pathname;
    const cookies = parseCookies(req);
    const session = verify(cookies.dbf_session);

    // 首页
    if ((route === '/' || route === '/index.html') && req.method === 'GET') {
      const htmlBody = fs.readFileSync(HTML_FILE);
      html(res, 200, htmlBody);
      return;
    }

    // 配置/会话状态（前端据此决定显示登录还是编辑）
    if (route === '/api/config' && req.method === 'GET') {
      json(res, 200, {
        ok: true,
        configured: !!(CLIENT_ID && CLIENT_SECRET),
        owner: OWNER, repo: REPO, branch: BRANCH,
        loggedIn: !!session,
        user: session ? { login: session.login, name: session.name, avatar: session.avatar } : null,
        canWrite: session ? !!session.canWrite : false,
      });
      return;
    }

    // 发起登录：跳转 GitHub 授权
    if (route === '/auth/login' && req.method === 'GET') {
      if (!CLIENT_ID || !CLIENT_SECRET) {
        html(res, 500, '<h2>尚未配置 GitHub OAuth</h2><p>请联系管理员在服务端填写 CLIENT_ID / CLIENT_SECRET。</p>');
        return;
      }
      const state = crypto.randomBytes(16).toString('hex');
      const redirectUri = baseUrl(req) + '/auth/callback';
      const params = new URLSearchParams({
        client_id: CLIENT_ID,
        redirect_uri: redirectUri,
        scope: 'public_repo',
        state,
        allow_signup: 'false',
      });
      res.writeHead(302, {
        'Set-Cookie': `dbf_state=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${secureFlag(req)}`,
        Location: 'https://github.com/login/oauth/authorize?' + params.toString(),
      });
      res.end();
      return;
    }

    // 授权回调：换 token、取用户、判权限、签发会话
    if (route === '/auth/callback' && req.method === 'GET') {
      const state = url.searchParams.get('state');
      const code = url.searchParams.get('code');
      if (!code) { html(res, 400, '<h2>登录取消或失败</h2><p>没有收到授权码，请重新登录。</p>'); return; }
      if (!state || state !== cookies.dbf_state) {
        html(res, 400, '<h2>登录校验失败</h2><p>状态不匹配，请重新登录。</p>'); return;
      }
      const redirectUri = baseUrl(req) + '/auth/callback';
      const tr = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { 'Accept': 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'dbf-chardata-editor' },
        body: JSON.stringify({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, code, redirect_uri: redirectUri }),
      });
      const tj = await tr.json();
      if (tj.error || !tj.access_token) {
        html(res, 502, `<h2>换取登录凭证失败</h2><pre>${escapeHtml(JSON.stringify(tj))}</pre>`);
        return;
      }
      const token = tj.access_token;
      const ur = await gh(`${API}/user`, token);
      const user = ur.ok ? await ur.json() : { login: 'unknown' };
      const write = await canPush(token);
      const payload = {
        token, login: user.login, name: user.name || user.login,
        avatar: user.avatar_url, canWrite: write, exp: Date.now() + WEEK,
      };
      res.writeHead(302, {
        'Set-Cookie': [
          `dbf_session=${sign(payload)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${WEEK / 1000}${secureFlag(req)}`,
          `dbf_state=; Path=/; Max-Age=0`,
        ],
        Location: '/',
      });
      res.end();
      return;
    }

    // 退出
    if (route === '/auth/logout' && req.method === 'GET') {
      res.writeHead(302, {
        'Set-Cookie': [`dbf_session=; Path=/; Max-Age=0`, `dbf_state=; Path=/; Max-Age=0`],
        Location: '/',
      });
      res.end();
      return;
    }

    // 读取数据（公开，未登录也能看）
    if (route === '/api/data' && req.method === 'GET') {
      const token = session ? session.token : null;
      const out = await readData(token);
      json(res, 200, {
        ok: true, count: out.data.length, data: out.data,
        canWrite: session ? !!session.canWrite : false,
      });
      return;
    }

    // 保存数据：必须有登录 token。不再预检权限——直接让 GitHub 的写入结果决定成败，
    // 避免 canPush 把限流/网络故障误判为“无权限”。写入失败会把 GitHub 真实错误透传。
    if (route === '/api/data' && req.method === 'POST') {
      if (!session || !session.token) {
        json(res, 401, { ok: false, error: '请先点右上角「用 GitHub 登录」再保存' });
        return;
      }
      const body = await readBody(req);
      if (!Array.isArray(body.data)) throw new Error('data 必须是数组');
      try {
        const result = await writeData(session.token, body.data, body.message);
        json(res, 200, { ok: true, ...result });
      } catch (e) {
        // 把 GitHub 的真实原因返回给前端，便于定位（如 403 权限、422 冲突、限流等）
        json(res, 403, { ok: false, error: '保存失败：' + (e.message || String(e)) });
      }
      return;
    }

    // 上传图片：图片进仓库 imgs/chars/upload/，直接由 GitHub 写入结果决定成败
    if (route === '/api/upload' && req.method === 'POST') {
      if (!session || !session.token) {
        json(res, 401, { ok: false, error: '请先点右上角「用 GitHub 登录」再上传图片' });
        return;
      }
      const body = await readBody(req);
      const { buf, ext } = parseImage(body.data);
      const fname = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
      const repoPath = `${UPLOAD_DIR}/${fname}`;
      try {
        const put = await gh(`${API}/repos/${OWNER}/${REPO}/contents/${repoPath}`, session.token, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: `upload: 角色图片 ${fname}`,
            content: buf.toString('base64'),
            branch: BRANCH,
          }),
        });
        if (!put.ok) {
          const t = await put.text().catch(() => '');
          throw new Error(`上传失败（HTTP ${put.status}）${t ? '：' + t.slice(0, 200) : ''}`);
        }
        // 返回给 img 字段用的路径：相对 page/ 目录，与既有 ../imgs/... 一致
        json(res, 200, { ok: true, path: '../' + repoPath, bytes: buf.length });
      } catch (e) {
        json(res, 403, { ok: false, error: e.message || String(e) });
      }
      return;
    }

    // 图片代理：把仓库里的图片透传出来，前端不用关心 raw 域名
    if (route === '/api/img' && req.method === 'GET') {
      const p = url.searchParams.get('p') || '';
      const rel = String(p).replace(/^(\.\.\/)+/, '').replace(/^\/+/, '');
      const target = RAW_BASE + rel.split('/').map(encodeURIComponent).join('/');
      const r = await fetch(target, { headers: { 'User-Agent': 'dbf-chardata-editor' } });
      if (!r.ok) { res.writeHead(404); res.end('not found'); return; }
      const buf = Buffer.from(await r.arrayBuffer());
      const ext = path.extname(rel).toLowerCase();
      const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml' }[ext] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'public, max-age=3600' });
      res.end(buf);
      return;
    }

    json(res, 404, { ok: false, error: '未知接口 ' + route });
  } catch (e) {
    json(res, 500, { ok: false, error: e.message || String(e) });
  }
});

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

server.listen(PORT, '0.0.0.0', () => {
  console.log('在线角色编辑器已启动');
  console.log(`监听端口： ${PORT}`);
  console.log(`目标仓库： ${OWNER}/${REPO} @ ${BRANCH}`);
  console.log(`OAuth 配置： ${CLIENT_ID && CLIENT_SECRET ? '已配置' : '未配置（登录功能不可用，仅可查看）'}`);
});
