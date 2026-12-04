// dev/serve.mjs — 极简静态服务器，用于在真实浏览器里预览侧栏 UI
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const root = process.cwd();
const port = Number(process.env.PORT || 8099);
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

http
  .createServer(async (req, res) => {
    try {
      const url = decodeURIComponent((req.url || '/').split('?')[0]);
      const target = path.join(root, url === '/' ? '/dev/preview.html' : url);
      if (!path.resolve(target).startsWith(path.resolve(root))) {
        res.writeHead(403).end('403');
        return;
      }
      const buf = await readFile(target);
      res.writeHead(200, {
        'Content-Type': types[path.extname(target).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(buf);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('404 Not Found');
    }
  })
  .listen(port, '127.0.0.1', () => {
    console.log(`preview: http://127.0.0.1:${port}/dev/preview.html`);
  });
