import { openDb, migrate, db } from '../src/db';
import { seedDatabase } from '../src/seed';
import { handle } from '../src/app';

export const BASE = 'http://127.0.0.1:3000';

export type Result = { status: number; text: string; location: string | null; headers: Headers };

export class Client {
  cookies = new Map<string, string>();
  csrf = '';
  /** IP واقعی اتصال برای آزمون محدودسازی تلاش ورود (پیش‌فرض: نامشخص) */
  remoteIp: string | null = null;
  /** سرآیند جعلی X-Forwarded-For برای آزمون مقاومت در برابر جعل */
  forwardedFor = '';
  /** سرآیند X-Forwarded-Proto برای آزمون کوکی Secure پشت proxy با TLS */
  forwardedProto = '';

  async req(method: string, path: string, body?: FormData): Promise<Result> {
    const headers: Record<string, string> = {};
    if (this.forwardedFor) headers['x-forwarded-for'] = this.forwardedFor;
    if (this.forwardedProto) headers['x-forwarded-proto'] = this.forwardedProto;
    if (this.cookies.size > 0) {
      headers.cookie = Array.from(this.cookies.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
    }
    const res = await handle(new Request(BASE + path, { method, headers, body }), this.remoteIp);
    const setCookies = res.headers.getSetCookie();
    for (const c of setCookies) {
      const pair = c.split(';')[0] ?? '';
      const idx = pair.indexOf('=');
      if (idx === -1) continue;
      const name = pair.slice(0, idx).trim();
      const value = pair.slice(idx + 1).trim();
      if (!value) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    const text = await res.text();
    const m = text.match(/name="_csrf" value="([^"]+)"/);
    if (m?.[1]) this.csrf = m[1];
    return { status: res.status, text, location: res.headers.get('location'), headers: res.headers };
  }

  async get(path: string): Promise<Result> {
    return this.req('GET', path);
  }

  async post(path: string, fields: Record<string, string | string[]>): Promise<Result> {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) {
      if (Array.isArray(v)) v.forEach((item) => fd.append(k, item));
      else fd.set(k, v);
    }
    if (!fd.has('_csrf')) fd.set('_csrf', this.csrf);
    return this.req('POST', path, fd);
  }

  /** ارسال فرم و دنبال کردن ریدایرکت ۳۰۳ مانند مرورگر */
  async postFollow(path: string, fields: Record<string, string | string[]>): Promise<Result> {
    const r = await this.post(path, fields);
    return this.follow(r);
  }

  async follow(r: Result): Promise<Result> {
    if (r.status === 303 && r.location) {
      const u = new URL(r.location, BASE);
      return this.get(u.pathname + u.search);
    }
    return r;
  }
}

export function resetDatabase(): void {
  openDb(':memory:');
  migrate(db());
}

export async function seededDatabase(): Promise<void> {
  resetDatabase();
  const logs = console.log;
  console.log = () => {};
  try {
    await seedDatabase();
  } finally {
    console.log = logs;
  }
}

export async function login(username: string, password: string): Promise<Client> {
  const client = new Client();
  const page = await client.get('/login');
  if (page.status !== 200) throw new Error(`login page ${page.status}`);
  const res = await client.post('/login', { username, password });
  if (res.status !== 303) throw new Error(`login failed for ${username}: ${res.status} ${res.text.slice(0, 300)}`);
  // صفحه بعد از ورود بارگذاری می‌شود تا توکن CSRF نشست جدید برداشته شود
  await client.follow(res);
  return client;
}

export function ids() {
  const item = (code: string) =>
    db().query<{ id: number }, [string]>('SELECT id FROM item WHERE code = ?').get(code)!.id;
  const unit = (itemCode: string, code: string) =>
    db()
      .query<{ id: number }, [number, string]>('SELECT id FROM item_unit WHERE item_id = ? AND code = ?')
      .get(item(itemCode), code)!.id;
  const market = (code: string) =>
    db().query<{ id: number }, [string]>('SELECT id FROM market WHERE code = ?').get(code)!.id;
  const user = (username: string) =>
    db().query<{ id: number }, [string]>('SELECT id FROM app_user WHERE username = ?').get(username)!.id;
  const route = (sm: string, dm: string) =>
    db()
      .query<{ id: number }, [string, string]>(
        `SELECT tr.id FROM transfer_route tr
         JOIN market s ON s.id = tr.source_market_id JOIN market d ON d.id = tr.dest_market_id
         WHERE s.code = ? AND d.code = ?`,
      )
      .get(sm, dm)!.id;
  const rate = (itemCode: string, marketCode: string) =>
    db()
      .query<{ id: number }, [string, string]>(
        `SELECT r.id FROM cash_rate r JOIN item i ON i.id = r.item_id JOIN market m ON m.id = r.market_id
         WHERE i.code = ? AND m.code = ? AND r.rate_type = 'buy'`,
      )
      .get(itemCode, marketCode)!.id;
  return { item, unit, market, user, route, rate };
}

export function latestPendingApproval(): { id: number; entity_id: number; version_id: number } | null {
  return (
    db()
      .query<{ id: number; entity_id: number; version_id: number }, []>(
        `SELECT id, entity_id, version_id FROM approval_request WHERE status = 'pending' ORDER BY id DESC LIMIT 1`,
      )
      .get() ?? null
  );
}

export function cashFormFields(over: Record<string, string> = {}) {
  const i = ids();
  return {
    item_id: String(i.item('USD')),
    market_id: String(i.market('TEHRAN')),
    unit_id: String(i.unit('USD', 'unit')),
    quote_item_id: String(i.item('IRT')),
    rate_type: 'buy',
    base_amount: '1',
    price: '100000',
    change_reason: '',
    mode: 'submit',
    form_ref: crypto.randomUUID(),
    idempotency_key: crypto.randomUUID(),
    ...over,
  };
}

export function publishedPrice(rateId: number): number | null {
  const row = db()
    .query<{ price: number | null }, [number]>(
      `SELECT price FROM cash_rate_version WHERE rate_id = ? AND status = 'published'`,
    )
    .get(rateId);
  // مقدار در پایگاه‌داده با مقیاس ۱۰^۴ ذخیره می‌شود؛ این تست واحد واقعی را برمی‌گرداند
  return row?.price === null || row?.price === undefined ? null : row.price / 10_000;
}

export function countPublished(rateId: number): number {
  return db()
    .query<{ c: number }, [number]>(`SELECT COUNT(*) AS c FROM cash_rate_version WHERE rate_id = ? AND status = 'published'`)
    .get(rateId)!.c;
}

export function auditActions(): string[] {
  return db()
    .query<{ action: string }, []>('SELECT action FROM audit_event ORDER BY id')
    .all()
    .map((r) => r.action);
}
