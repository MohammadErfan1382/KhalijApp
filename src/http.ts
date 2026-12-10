import { loadSession } from './auth';
import type { SessionRow, UserRow } from './db';
import { AuthError } from './auth';
import { MoneyError } from './money';
import { WorkflowError } from './workflow';
import { audit } from './audit';
import { renderErrorPage } from './ui';
import { config } from './config';

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type Ctx = {
  req: Request;
  url: URL;
  params: Record<string, string>;
  user: UserRow | null;
  session: SessionRow | null;
  csrf: string;
  form: FormData;
  ip: string;
  json: boolean;
  query: (key: string) => string;
  qint: (key: string) => number | null;
};

export type Handler = (ctx: Ctx) => Response | Promise<Response>;

type RouteDef = {
  method: string;
  pattern: string;
  regex: RegExp;
  keys: string[];
  handler: Handler;
  isPublic: boolean;
  json: boolean;
};

const routes: RouteDef[] = [];

function compile(pattern: string): { regex: RegExp; keys: string[] } {
  const keys: string[] = [];
  const source = pattern
    .split('/')
    .map((part) => {
      if (part.startsWith(':')) {
        keys.push(part.slice(1));
        return '([^/]+)';
      }
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { regex: new RegExp(`^${source}/?$`), keys };
}

function route(
  method: string,
  pattern: string,
  handler: Handler,
  opts: { public?: boolean; json?: boolean } = {},
): void {
  const { regex, keys } = compile(pattern);
  routes.push({ method: method.toUpperCase(), pattern, regex, keys, handler, isPublic: Boolean(opts.public), json: Boolean(opts.json) });
}

export const get = (p: string, h: Handler, o?: { public?: boolean; json?: boolean }) => route('GET', p, h, o);
export const post = (p: string, h: Handler, o?: { public?: boolean; json?: boolean }) => route('POST', p, h, o);

export function html(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

export function redirect(to: string, opts: { notice?: string; error?: string } = {}): Response {
  const u = new URL(to, 'http://placeholder.local');
  if (opts.notice) u.searchParams.set('notice', opts.notice);
  if (opts.error) u.searchParams.set('error', opts.error);
  const target = u.pathname + (u.search ? u.search : '');
  return new Response(null, { status: 303, headers: { location: target } });
}

function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.get('cookie') ?? '';
  const out: Record<string, string> = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function randomToken(): string {
  const a = new Uint8Array(24);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}

export const SESSION_COOKIE = 'sid';
export const CSRF_COOKIE = 'csrf';

function sessionCookie(token: string, maxAgeSeconds: number, secure: boolean): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${
    secure ? '; Secure' : ''
  }`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

/**
 * IP مؤثر درخواست. سرآیندهای proxy فقط با `TRUST_PROXY=true` معتبرند؛
 * وگرنه IP واقعی اتصال (که سرور گزارش می‌کند) استفاده می‌شود تا جعل سرآیند
 * دامنهٔ قفل ورود و سابقهٔ حسابرسی را عوض نکند.
 *
 * با `TRUST_PROXY=true` پرش درست زنجیرهٔ `X-Forwarded-For` از راست گرفته می‌شود:
 * تعداد `TRUST_PROXY_HOPS` پرش از انتها. با یک proxy همین آخرین پرش است.
 * با دو proxy، آخرین پرش آدرس proxy اول است، پس باید `TRUST_PROXY_HOPS=2`
 * باشد تا IP واقعی کاربر به دست آید. مقدارهای سمت چپ را کاربر می‌تواند جعل کند.
 *
 * اگر زنجیره از `TRUST_PROXY_HOPS` کوتاه‌تر باشد، یک proxy مطمئن سرآیند را
 * اضافه نکرده است؛ در این حالت هیچ مقدار `X-Forwarded-For` ملاک نیست و IP
 * اتصال (یا `CF-Connecting-IP`) استفاده می‌شود تا چپ‌ترین مقدار جعلی دامنهٔ
 * قفل نسازد.
 */
export function clientIp(req: Request, remoteIp: string | null = null): string {
  const peer = remoteIp?.trim() || 'local';
  if (!config.trustProxy) return peer;
  const chain = (req.headers.get('x-forwarded-for') ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  const cloudflare = req.headers.get('cf-connecting-ip')?.trim() ?? '';
  const hops = Math.max(1, config.trustProxyHops);
  if (chain.length < hops) return cloudflare || peer;
  const trustedHop = chain[chain.length - hops] ?? '';
  return trustedHop || cloudflare || peer;
}

/** مسیریابی و اجرای درخواست؛ همه دسترسی‌ها سمت سرور اعمال می‌شوند (D-09) */
export async function handleRequest(req: Request, remoteIp: string | null = null): Promise<Response> {
  const url = new URL(req.url);
  const cookies = parseCookies(req);
  const method = req.method.toUpperCase();
  const path = url.pathname;

  const match = routes.find((r) => r.method === method && r.regex.test(path));
  const extraCookies: string[] = [];
  const ip = clientIp(req, remoteIp);

  let user: UserRow | null = null;
  let session: SessionRow | null = null;
  const lookup = loadSession(cookies[SESSION_COOKIE] ?? null);
  if (lookup.ok) {
    user = lookup.user;
    session = lookup.session;
  } else if (lookup.reason === 'disabled' || lookup.reason === 'expired' || lookup.reason === 'revoked') {
    extraCookies.push(clearSessionCookie());
  }

  let anonCsrf = cookies[CSRF_COOKIE];
  if (!anonCsrf) {
    anonCsrf = randomToken();
    extraCookies.push(`${CSRF_COOKIE}=${anonCsrf}; Path=/; SameSite=Lax; Max-Age=86400`);
  }

  if (!match) {
    const res = renderNotFound(user);
    for (const c of extraCookies) res.headers.append('set-cookie', c);
    return res;
  }

  const params: Record<string, string> = {};
  const m = match.regex.exec(path);
  if (m) {
    match.keys.forEach((k, i) => {
      const raw = m[i + 1];
      if (raw !== undefined) params[k] = decodeURIComponent(raw);
    });
  }

  if (!match.isPublic && !user) {
    const res = new Response(null, {
      status: 303,
      headers: { location: `/login?next=${encodeURIComponent(path + (url.search || ''))}` },
    });
    for (const c of extraCookies) res.headers.append('set-cookie', c);
    return res;
  }

  let form = new FormData();
  if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
    const contentType = req.headers.get('content-type') ?? '';
    try {
      if (contentType.includes('application/json')) {
        const data = (await req.json()) as Record<string, unknown>;
        for (const [k, v] of Object.entries(data)) form.set(k, typeof v === 'string' ? v : JSON.stringify(v));
      } else {
        // نوع FormData کتابخانه undici با نوع سراسری Bun یکی نیست؛ یک کست در همین مرز کافی است
        form = (await req.formData()) as FormData;
      }
    } catch {
      return match.json
        ? json({ error: 'بدنه درخواست نامعتبر است.' }, 400)
        : html(renderErrorPage(user, 'درخواست نامعتبر', 'بدنه درخواست قابل خواندن نیست.', '/', session?.csrf_token ?? anonCsrf), 400);
    }
  }

  const csrfExpected = session?.csrf_token ?? anonCsrf;
  if (method !== 'GET' && method !== 'HEAD') {
    const token = String(form.get('_csrf') ?? '');
    if (!token || token !== csrfExpected) {
      audit({ actorId: user?.id ?? null, action: 'csrf.rejected', entityKind: 'request', method, reason: path, ip });
      return match.json
        ? json({ error: 'توکن امنیتی نامعتبر است.' }, 403)
        : html(
            renderErrorPage(user, 'خطای امنیتی', 'توکن امنیتی نامعتبر است؛ صفحه را دوباره بارگذاری کنید.', '/', csrfExpected),
            403,
          );
    }
  }

  const ctx: Ctx = {
    req,
    url,
    params,
    user,
    session,
    csrf: csrfExpected,
    form,
    ip,
    json: match.json,
    query: (key: string) => url.searchParams.get(key) ?? '',
    qint: (key: string) => {
      const raw = url.searchParams.get(key);
      if (!raw) return null;
      const n = Number(raw);
      return Number.isSafeInteger(n) ? n : null;
    },
  };

  try {
    const res = await match.handler(ctx);
    for (const c of extraCookies) res.headers.append('set-cookie', c);
    return res;
  } catch (err) {
    return errorResponse(err, ctx, extraCookies);
  }
}

function errorResponse(err: unknown, ctx: Ctx, extraCookies: string[] = []): Response {
  let status = 400;
  let message = 'خطای نامشخص';
  let code = 'error';
  if (err instanceof WorkflowError) {
    message = err.message;
    code = err.code;
    status = err.code === 'forbidden' ? 403 : err.code === 'conflict' ? 409 : 400;
    if (err.code === 'conflict') {
      audit({
        actorId: ctx.user?.id ?? null,
        action: 'workflow.conflict',
        entityKind: 'request',
        method: ctx.req.method,
        reason: err.message,
        ip: ctx.ip,
      });
    }
  } else if (err instanceof AuthError) {
    message = err.message;
    code = err.code;
    status = 400;
  } else if (err instanceof MoneyError) {
    message = err.message;
    code = 'money';
  } else if (err instanceof HttpError) {
    message = err.message;
    status = err.status;
    code = 'http';
  } else {
    console.error('[unhandled]', err);
    message = 'خطای داخلی سرور رخ داد.';
    status = 500;
    code = 'internal';
  }
  let res: Response;
  if (ctx.json) {
    res = json({ error: message, code }, status);
  } else {
    res = html(renderErrorPage(ctx.user, status === 403 ? 'دسترسی مجاز نیست' : 'خطا', message, ctx.url.pathname, ctx.csrf), status);
  }
  for (const c of extraCookies) res.headers.append('set-cookie', c);
  return res;
}

function renderNotFound(user: UserRow | null): Response {
  return html(renderErrorPage(user, 'صفحه پیدا نشد', 'مسیر درخواستی وجود ندارد.'), 404);
}

export function setSessionCookie(res: Response, token: string, maxAge: number, secure: boolean): void {
  res.headers.append('set-cookie', sessionCookie(token, maxAge, secure));
}

/**
 * آدرس امن. پروتکل درخواست ملاک اول است. پشت reverse proxy با TLS، برنامه
 * درخواست `http` می‌گیرد؛ در این حالت فقط با `TRUST_PROXY=true` سرآیند
 * `X-Forwarded-Proto` ملاک است و آخرین پرش خوانده می‌شود، چون همان را proxy
 * مطمئن نوشته و مقدارهای قبلی را کاربر می‌تواند جعل کند.
 */
export function isSecure(req: Request): boolean {
  if (new URL(req.url).protocol === 'https:') return true;
  if (!config.trustProxy) return false;
  const proto = (req.headers.get('x-forwarded-proto') ?? '').split(',').pop()?.trim().toLowerCase();
  return proto === 'https';
}

export function requireUser(ctx: Ctx): UserRow {
  if (!ctx.user) throw new HttpError(401, 'ورود لازم است.');
  return ctx.user;
}

export function formString(ctx: Ctx, key: string): string {
  const v = ctx.form.get(key);
  return typeof v === 'string' ? v.trim() : '';
}

export function formInt(ctx: Ctx, key: string): number | null {
  const raw = formString(ctx, key);
  if (!raw) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

export function formBool(ctx: Ctx, key: string): boolean {
  const raw = formString(ctx, key);
  return ['1', 'on', 'true', 'yes'].includes(raw);
}

export { page } from './ui';
