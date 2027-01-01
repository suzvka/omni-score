import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function resolveEsbuild() {
  const req = createRequire(path.join(ROOT, 'package.json'));
  try { return req('esbuild'); } catch {}
  const vitestPkg = req.resolve('vitest/package.json');
  const vreq = createRequire(vitestPkg);
  const vitePath = vreq.resolve('vite');
  const vreq2 = createRequire(vitePath);
  return vreq2('esbuild');
}
const esbuild = resolveEsbuild();

// Rebuild on each /bundle.js request so a browser reload always picks up edits.
async function freshBundle() {
  const result = await esbuild.build({
    entryPoints: [path.join(ROOT, 'playground', 'main.tsx')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    jsx: 'automatic',
    sourcemap: 'inline',
    define: { 'process.env.NODE_ENV': '"development"' },
    logLevel: 'silent',
  });
  return result.outputFiles[0].contents;
}

const PORT = Number(process.env.PG_PORT || 5199);
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host}`);
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(path.join(ROOT, 'playground', 'index.html')));
      return;
    }
    if (url.pathname === '/style.css') {
      res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store' });
      res.end(fs.readFileSync(path.join(ROOT, 'style.css')));
      return;
    }
    if (url.pathname === '/bundle.js') {
      const body = await freshBundle();
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
      res.end(Buffer.from(body));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  } catch (err) {
    console.error(err);
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(String(err?.stack || err));
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`omni-score playground listening on http://127.0.0.1:${PORT}`);
});
