import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const POC_ROOT = path.resolve(__dirname, '..');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ps1': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

export async function startPocServer(options = {}) {
  const { port = 8771, host = '127.0.0.1', rootDir = POC_ROOT, extraRoutes = null } = options;

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://${host}:${port}`);
      const reqPath = decodeURIComponent(urlObj.pathname);

      if (typeof extraRoutes === 'function') {
        const handled = await extraRoutes(req, res, urlObj, reqPath);
        if (handled) return;
      }

      const relPath = reqPath === '/' ? 'ocr/index.html' : reqPath.replace(/^\/+/, '');
      const fullPath = path.resolve(rootDir, relPath);
      if (!fullPath.startsWith(rootDir)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }

      const stat = await fs.stat(fullPath).catch(() => null);
      if (!stat || !stat.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const ext = path.extname(fullPath).toLowerCase();
      const data = await fs.readFile(fullPath);
      const totalLen = data.length;
      const baseHeaders = {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Cache-Control': 'no-store',
      };

      const rangeHeader = req.headers.range;
      if (rangeHeader) {
        const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
        if (match) {
          let start = match[1] ? Number(match[1]) : 0;
          let end = match[2] ? Number(match[2]) : totalLen - 1;
          if (!match[1] && match[2]) {
            start = Math.max(0, totalLen - Number(match[2]));
            end = totalLen - 1;
          }
          if (start < 0 || end >= totalLen || start > end) {
            res.writeHead(416, {
              ...baseHeaders,
              'Content-Range': `bytes */${totalLen}`,
            });
            res.end();
            return;
          }
          const slice = data.subarray(start, end + 1);
          res.writeHead(206, {
            ...baseHeaders,
            'Content-Range': `bytes ${start}-${end}/${totalLen}`,
            'Content-Length': slice.length,
          });
          res.end(slice);
          return;
        }
      }

      res.writeHead(200, {
        ...baseHeaders,
        'Content-Length': totalLen,
      });
      res.end(data);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(String(err?.message ?? err));
    }
  });

  await new Promise((resolve) => server.listen(port, host, resolve));
  const addr = server.address();
  return {
    server,
    port: typeof addr === 'object' && addr ? addr.port : port,
    baseUrl: `http://${host}:${typeof addr === 'object' && addr ? addr.port : port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const port = Number(process.env.PORT || 8771);
  const { baseUrl } = await startPocServer({ port });
  console.log(`FocusRecorder Phase 2 OCR PoC server listening at ${baseUrl}/ocr/index.html`);
}
