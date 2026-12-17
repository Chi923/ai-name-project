/**
 * 本地开发服务器（零登录、零额外依赖）
 *
 * 作用：在本地完整复现 Vercel 的静态托管 + Serverless 路由，
 *      这样不装 CLI、不登录 Vercel 也能 `node server.js` 直接调试。
 *
 * 用法：node server.js   （或 npm run dev，默认端口 3000）
 */

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);

/* ---------- 载入 .env（已存在的环境变量优先，不覆盖） ---------- */
async function loadEnv() {
  for (const file of ['.env.local', '.env']) {
    const full = path.join(ROOT, file);
    if (!existsSync(full)) continue;
    const text = await readFile(full, 'utf8');
    for (const line of text.split('\n')) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (!m) continue;
      const [, key, raw] = m;
      if (process.env[key] !== undefined && process.env[key] !== '') continue;
      process.env[key] = raw.replace(/^['"]|['"]$/g, '');
    }
    console.log(`[env] loaded ${file}`);
  }
}

await loadEnv();

const { default: handler } = await import('./api/name.js');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);

  // ---- API 路由：与 Vercel 一致，预先解析 JSON body ----
  if (pathname === '/api/name' || pathname === '/api/name/') {
    if (req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => {
        raw += c;
        if (raw.length > 1_000_000) req.destroy();
      });
      req.on('end', () => {
        const type = String(req.headers['content-type'] || '');
        if (type.includes('application/json') && raw) {
          try {
            req.body = JSON.parse(raw);
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            return res.end(JSON.stringify({ error: '请求体不是合法 JSON' }));
          }
        } else {
          req.body = {};
        }
        handler(req, res).catch((err) => {
          console.error('[handler crash]', err);
          if (!res.writableEnded) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: '服务端异常' }));
          }
        });
      });
      return;
    }
    handler(req, res).catch((err) => {
      console.error('[handler crash]', err);
      if (!res.writableEnded) res.end();
    });
    return;
  }

  if (pathname.startsWith('/api/')) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ error: '接口不存在' }));
  }

  // ---- 静态文件 ----
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.join(ROOT, rel);
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  try {
    const data = await readFile(filePath);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  }
});

server.listen(PORT, () => {
  console.log(`\n  AI 起名应用  →  http://localhost:${PORT}`);
  console.log(`  模型: ${process.env.ARK_MODEL || 'doubao-seed-2-1-lite-260915'}`);
  console.log(`  Supabase: ${process.env.SUPABASE_URL ? '已配置' : '未配置（结果不会入库）'}\n`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log('\n[server] shutting down');
    server.close(() => process.exit(0));
  });
}
