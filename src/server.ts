import { config } from './config';
import { db, migrate } from './db';
import { handle, registerRoutes } from './app';

registerRoutes();
migrate(db());

const staticRoot = `${process.cwd()}/public`;

const server = Bun.serve({
  port: config.port,
  hostname: '127.0.0.1',
  async fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/static/')) {
      const name = url.pathname.slice('/static/'.length);
      if (!/^[a-zA-Z0-9._-]+$/.test(name)) return new Response('not found', { status: 404 });
      const file = Bun.file(`${staticRoot}/${name}`);
      if (!(await file.exists())) return new Response('not found', { status: 404 });
      return new Response(file, {
        headers: { 'cache-control': 'public, max-age=300', 'content-type': name.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/octet-stream' },
      });
    }
    return handle(req, server.requestIP(req)?.address ?? null);
  },
});

console.log(`صرافی خلیج — سرور روی http://127.0.0.1:${server.port} اجرا شد`);
console.log(`پایگاه‌داده: ${config.dbPath}`);
