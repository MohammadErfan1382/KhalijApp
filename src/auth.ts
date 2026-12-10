import { db, now, type SessionRow, type UserRow } from './db';
import { config } from './config';
import { audit } from './audit';

export class AuthError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export async function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password, { algorithm: 'argon2id', memoryCost: 19456, timeCost: 2 });
}

export async function verifyPassword(password: string, hash: string | null): Promise<boolean> {
  if (!hash) return false;
  try {
    return await Bun.password.verify(password, hash);
  } catch {
    return false;
  }
}

function randomToken(bytes = 32): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------------- نشست ----------------
export function createSession(userId: number, ip: string | null, userAgent: string | null): SessionRow {
  const token = randomToken();
  const csrf = randomToken(24);
  const createdAt = now();
  const expires = new Date(Date.now() + config.sessionTtlHours * 3600_000).toISOString();
  db().run(
    `INSERT INTO session (token, user_id, csrf_token, created_at, expires_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [token, userId, csrf, createdAt, expires, ip, userAgent],
  );
  return db().query<SessionRow, [string]>('SELECT * FROM session WHERE token = ?').get(token)!;
}

export type SessionLookup =
  | { ok: true; session: SessionRow; user: UserRow }
  | { ok: false; reason: 'missing' | 'expired' | 'revoked' | 'disabled' };

/**
 * بارگذاری نشست با بررسی وضعیت فعلی حساب در هر درخواست.
 * غیرفعال‌شدن حساب یا لغو نشست، درخواست بعدی را (حتی با کوکی معتبر) رد می‌کند.
 */
export function loadSession(token: string | null): SessionLookup {
  if (!token) return { ok: false, reason: 'missing' };
  const session = db().query<SessionRow, [string]>('SELECT * FROM session WHERE token = ?').get(token);
  if (!session) return { ok: false, reason: 'missing' };
  if (session.revoked_at) return { ok: false, reason: 'revoked' };
  if (new Date(session.expires_at).getTime() <= Date.now()) return { ok: false, reason: 'expired' };
  const user = db().query<UserRow, [number]>('SELECT * FROM app_user WHERE id = ?').get(session.user_id);
  if (!user) return { ok: false, reason: 'missing' };
  if (user.is_active !== 1 || user.status !== 'active') {
    db().run('UPDATE session SET revoked_at = ? WHERE id = ?', [now(), session.id]);
    return { ok: false, reason: 'disabled' };
  }
  return { ok: true, session, user };
}

export function revokeSession(token: string): void {
  db().run('UPDATE session SET revoked_at = ? WHERE token = ? AND revoked_at IS NULL', [now(), token]);
}

export function revokeAllSessionsFor(userId: number): number {
  const res = db().run('UPDATE session SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', [now(), userId]);
  return res.changes;
}

// ---------------- هویت و کاربر ----------------
export const PROVIDERS = ['password', 'mobile', 'google'] as const;
export type Provider = (typeof PROVIDERS)[number];

export function findByIdentity(provider: Provider, subject: string): UserRow | null {
  return (
    db()
      .query<UserRow, [string, string]>(
        `SELECT u.* FROM app_user u JOIN user_identity i ON i.user_id = u.id
         WHERE i.provider = ? AND i.subject = ?`,
      )
      .get(provider, subject) ?? null
  );
}

export function attachIdentity(userId: number, provider: Provider, subject: string): void {
  db()
    .query(`INSERT INTO user_identity (user_id, provider, subject, created_at) VALUES (?, ?, ?, ?)
            ON CONFLICT(provider, subject) DO UPDATE SET user_id = excluded.user_id`)
    .run(userId, provider, subject, now());
}

export function findUserByUsername(username: string): UserRow | null {
  return (
    db()
      .query<UserRow, [string]>('SELECT * FROM app_user WHERE lower(username) = lower(?)')
      .get(username.trim()) ?? null
  );
}

export function findUserByMobile(mobile: string): UserRow | null {
  return db().query<UserRow, [string]>('SELECT * FROM app_user WHERE mobile = ?').get(normalizeMobile(mobile)) ?? null;
}

export function normalizeMobile(raw: string): string {
  let s = String(raw ?? '').trim();
  s = s.replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));
  s = s.replace(/[^\d+]/g, '');
  if (s.startsWith('0098')) s = '+98' + s.slice(4);
  if (s.startsWith('0') && s.length === 11) s = '+98' + s.slice(1);
  return s;
}

/** ثبت درخواست حساب جدید؛ امکان ورود فقط پس از تأیید ادمین (سیاست دعوت/تأیید) */
export function requestNewAccount(input: {
  fullName: string;
  mobile?: string | null;
  email?: string | null;
  provider: Provider;
  subject: string;
}): UserRow {
  const existing = findByIdentity(input.provider, input.subject);
  if (existing) return existing;
  const ts = now();
  // اگر همین موبایل/ایمیل از قبل حسابی دارد، هویت جدید به همان حساب متصل می‌شود
  const existingByMobile = input.mobile ? findUserByMobile(input.mobile) : null;
  const existingByEmail = input.email
    ? db().query<UserRow, [string]>('SELECT * FROM app_user WHERE lower(email) = lower(?)').get(input.email)
    : null;
  const linked = existingByMobile ?? existingByEmail;
  if (linked) {
    attachIdentity(linked.id, input.provider, input.subject);
    if (input.mobile) attachIdentity(linked.id, 'mobile', normalizeMobile(input.mobile));
    return linked;
  }
  const res = db().run(
    `INSERT INTO app_user (username, full_name, mobile, email, status, is_active, created_at)
     VALUES (NULL, ?, ?, ?, 'pending', 1, ?)`,
    [input.fullName || 'کاربر جدید', input.mobile ? normalizeMobile(input.mobile) : null, input.email ?? null, ts],
  );
  const userId = Number(res.lastInsertRowid);
  attachIdentity(userId, input.provider, input.subject);
  // سیاست دعوت: اگر دعوت‌نامه باز برای این موبایل/ایمیل وجود دارد، حساب فعال می‌شود
  const normalizedMobile = input.mobile ? normalizeMobile(input.mobile) : null;
  const invitation = db()
    .query<{ id: number; role_code: string | null }, [string | null, string | null]>(
      `SELECT id, role_code FROM invitation
       WHERE status = 'open' AND ((mobile IS NOT NULL AND mobile = ?) OR (email IS NOT NULL AND lower(email) = lower(?)))
       ORDER BY id LIMIT 1`,
    )
    .get(normalizedMobile, input.email ?? null);
  if (invitation) {
    const role = invitation.role_code
      ? db().query<{ id: number }, [string]>('SELECT id FROM role WHERE code = ?').get(invitation.role_code)
      : null;
    db().run(`UPDATE app_user SET status = 'active', is_active = 1 WHERE id = ?`, [userId]);
    db().run(`UPDATE invitation SET status = 'accepted', accepted_at = ? WHERE id = ?`, [ts, invitation.id]);
    if (role) db().query('INSERT INTO user_role (user_id, role_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(userId, role.id);
    audit({ actorId: null, action: 'user.invitation_accepted', entityKind: 'user', entityId: userId, method: input.provider });
  }
  if (input.mobile) {
    db()
      .query(`INSERT INTO user_identity (user_id, provider, subject, created_at) VALUES (?, 'mobile', ?, ?)
              ON CONFLICT(provider, subject) DO NOTHING`)
      .run(userId, normalizeMobile(input.mobile), ts);
  }
  if (input.email) {
    db()
      .query(`INSERT INTO user_identity (user_id, provider, subject, created_at) VALUES (?, 'google', ?, ?)
              ON CONFLICT(provider, subject) DO NOTHING`)
      .run(userId, input.email.toLowerCase(), ts);
  }
  audit({
    actorId: null,
    action: 'user.signup_requested',
    entityKind: 'user',
    entityId: userId,
    method: input.provider,
    details: { mobile: input.mobile ?? null, email: input.email ?? null },
  });
  return db().query<UserRow, [number]>('SELECT * FROM app_user WHERE id = ?').get(userId)!;
}

export function ensureLoginAllowed(user: UserRow): void {
  if (user.is_active !== 1 || user.status === 'disabled') {
    throw new AuthError('disabled', 'حساب شما غیرفعال است. با مدیر تماس بگیرید.');
  }
  if (user.status === 'pending') {
    throw new AuthError('pending', 'حساب شما در انتظار تأیید ادمین است.');
  }
}

// ---------------- محدودسازی تلاش ورود با رمز ----------------
export const LOGIN_MAX_FAILURES_PER_USER = 5;
export const LOGIN_MAX_FAILURES_PER_IP = 20;
const LOGIN_FAILURE_WINDOW_MS = 15 * 60_000;
const LOGIN_LOCK_MS = 15 * 60_000;

export type LoginLock = { locked: false } | { locked: true; minutesLeft: number; scope: 'username' | 'ip' };

export function normalizeUsername(raw: string): string {
  return raw.trim().toLowerCase();
}

type FailureRow = { c: number; last: string | null };

function countFailures(scope: 'username' | 'ip', value: string, since: string): FailureRow {
  const sql =
    scope === 'username'
      ? `SELECT COUNT(*) AS c, MAX(at) AS last FROM audit_event
         WHERE action = 'auth.login_failed' AND at >= ? AND json_extract(details, '$.username') = ?`
      : `SELECT COUNT(*) AS c, MAX(at) AS last FROM audit_event
         WHERE action = 'auth.login_failed' AND at >= ? AND ip = ?`;
  return db().query<FailureRow, [string, string]>(sql).get(since, value) ?? { c: 0, last: null };
}

/**
 * آدرس‌های loopback و نامشخص دامنهٔ قفل IP نمی‌سازند.
 * پشت reverse proxy همهٔ درخواست‌ها از 127.0.0.1 می‌آیند؛ قفل بر پایهٔ آن
 * همهٔ کاربران را با هم قفل می‌کند، پس در این حالت فقط نام کاربری قفل می‌شود.
 */
export function isLockableIp(ip: string | null): ip is string {
  if (!ip) return false;
  const v = ip.trim().toLowerCase();
  if (!v || v === 'local' || v === 'unknown') return false;
  if (v === '::1' || v === '::' || v === '0.0.0.0') return false;
  const bare = v.startsWith('::ffff:') ? v.slice(7) : v;
  return !bare.startsWith('127.');
}

/**
 * قفل موقت پس از تکرار شکست ورود با رمز؛ بر پایهٔ نام کاربری و IP.
 * منبع شمارش، همان رویدادهای `auth.login_failed` در جدول حسابرسی است؛ جدول جدا لازم نیست.
 */
export function loginLock(usernameRaw: string, ip: string | null): LoginLock {
  const since = new Date(Date.now() - LOGIN_FAILURE_WINDOW_MS).toISOString();
  const byUser = countFailures('username', normalizeUsername(usernameRaw), since);
  const byIp = isLockableIp(ip) ? countFailures('ip', ip, since) : { c: 0, last: null };
  const scopes: { scope: 'username' | 'ip'; row: FailureRow; max: number }[] = [
    { scope: 'username', row: byUser, max: LOGIN_MAX_FAILURES_PER_USER },
    { scope: 'ip', row: byIp, max: LOGIN_MAX_FAILURES_PER_IP },
  ];
  for (const { scope, row, max } of scopes) {
    if (row.c < max || !row.last) continue;
    const leftMs = new Date(row.last).getTime() + LOGIN_LOCK_MS - Date.now();
    if (leftMs > 0) return { locked: true, scope, minutesLeft: Math.max(1, Math.ceil(leftMs / 60_000)) };
  }
  return { locked: false };
}

const LOGIN_BLOCKED_LOG_WINDOW_MS = 5 * 60_000;

/**
 * ثبت قفل در حسابرسی، حداکثر یک بار در هر پنج دقیقه برای هر دامنه (نام کاربری یا IP).
 * تلاش‌های تکراری در حالت قفل صفحهٔ خطا می‌گیرند ولی سابقه را پر نمی‌کنند.
 */
export function recordLoginBlocked(input: { username: string; ip: string | null; scope: 'username' | 'ip' }): void {
  const username = normalizeUsername(input.username);
  const value = input.scope === 'username' ? username : (input.ip ?? '');
  if (!value) return;
  const since = new Date(Date.now() - LOGIN_BLOCKED_LOG_WINDOW_MS).toISOString();
  const sql =
    input.scope === 'username'
      ? `SELECT COUNT(*) AS c FROM audit_event
         WHERE action = 'auth.login_blocked' AND at >= ? AND json_extract(details, '$.scope') = 'username'
           AND json_extract(details, '$.username') = ?`
      : `SELECT COUNT(*) AS c FROM audit_event
         WHERE action = 'auth.login_blocked' AND at >= ? AND json_extract(details, '$.scope') = 'ip' AND ip = ?`;
  const seen = db().query<{ c: number }, [string, string]>(sql).get(since, value);
  if ((seen?.c ?? 0) > 0) return;
  audit({
    actorId: null,
    action: 'auth.login_blocked',
    method: 'password',
    details: { username, scope: input.scope },
    ip: input.ip,
  });
}

// ---------------- کد یک‌بارمصرف ----------------
const OTP_TTL_MS = 5 * 60_000;
const OTP_MAX_ATTEMPTS = 5;

// محدودسازی درخواست و بررسی کد در بازهٔ ۱۵ دقیقه؛ قفل رمز این مسیر را نمی‌پوشاند.
export const OTP_MAX_REQUESTS_PER_MOBILE = 3;
export const OTP_MAX_REQUESTS_PER_IP = 10;
export const OTP_MAX_FAILURES_PER_MOBILE = 10;
export const OTP_MAX_FAILURES_PER_IP = 20;
const OTP_WINDOW_MS = 15 * 60_000;

export type OtpLimit = { limited: false } | { limited: true; scope: 'mobile' | 'ip'; minutesLeft: number };

/**
 * شمارش رویدادهای کد یک‌بارمصرف برای یک شماره و یک IP در پنجرهٔ زمانی.
 * منبع همان جدول حسابرسی است؛ جدول جدا لازم نیست. آدرس loopback و نامشخص
 * دامنه نمی‌سازد (مانند قفل رمز)، وگرنه پشت proxy همه با هم محدود می‌شدند.
 */
function countOtpEvents(action: string, mobile: string, ip: string | null, since: string) {
  const byMobile =
    db()
      .query<FailureRow, [string, string, string]>(
        `SELECT COUNT(*) AS c, MAX(at) AS last FROM audit_event
         WHERE action = ? AND at >= ? AND json_extract(details, '$.mobile') = ?`,
      )
      .get(action, since, mobile) ?? { c: 0, last: null };
  const byIp = isLockableIp(ip)
    ? (db()
        .query<FailureRow, [string, string, string]>(
          `SELECT COUNT(*) AS c, MAX(at) AS last FROM audit_event WHERE action = ? AND at >= ? AND ip = ?`,
        )
        .get(action, since, ip) ?? { c: 0, last: null })
    : { c: 0, last: null };
  return { byMobile, byIp };
}

function otpLimit(
  action: string,
  mobileRaw: string,
  ip: string | null,
  maxMobile: number,
  maxIp: number,
): OtpLimit {
  const since = new Date(Date.now() - OTP_WINDOW_MS).toISOString();
  const { byMobile, byIp } = countOtpEvents(action, normalizeMobile(mobileRaw), ip, since);
  const scopes: { scope: 'mobile' | 'ip'; row: FailureRow; max: number }[] = [
    { scope: 'mobile', row: byMobile, max: maxMobile },
    { scope: 'ip', row: byIp, max: maxIp },
  ];
  for (const { scope, row, max } of scopes) {
    if (row.c < max || !row.last) continue;
    const leftMs = new Date(row.last).getTime() + OTP_WINDOW_MS - Date.now();
    if (leftMs > 0) return { limited: true, scope, minutesLeft: Math.max(1, Math.ceil(leftMs / 60_000)) };
  }
  return { limited: false };
}

/** سقف درخواست کد: ۳ بار برای یک شماره و ۱۰ بار از یک IP در ۱۵ دقیقه */
export function otpRequestLimit(mobile: string, ip: string | null): OtpLimit {
  return otpLimit('auth.otp_requested', mobile, ip, OTP_MAX_REQUESTS_PER_MOBILE, OTP_MAX_REQUESTS_PER_IP);
}

/** سقف بررسی ناموفق کد: ۱۰ بار برای یک شماره و ۲۰ بار از یک IP در ۱۵ دقیقه */
export function otpVerifyLimit(mobile: string, ip: string | null): OtpLimit {
  return otpLimit('auth.otp_failed', mobile, ip, OTP_MAX_FAILURES_PER_MOBILE, OTP_MAX_FAILURES_PER_IP);
}

function otpLimitMessage(scope: 'mobile' | 'ip', minutesLeft: number): string {
  const target = scope === 'mobile' ? 'این شماره' : 'این IP';
  return `تعداد تلاش برای ${target} بیش از حد مجاز است؛ ${minutesLeft} دقیقه دیگر تلاش کنید.`;
}

function hashCode(code: string): string {
  return new Bun.CryptoHasher('sha256').update(code).digest('hex');
}

export type OtpResult = {
  channel: 'sms' | 'simulator';
  sent: boolean;
  devCode?: string;
  error?: string;
};

export async function requestOtp(mobileRaw: string, ip: string | null = null): Promise<OtpResult> {
  const mobile = normalizeMobile(mobileRaw);
  if (!/^\+?\d{10,15}$/.test(mobile)) throw new AuthError('mobile', 'شماره موبایل معتبر نیست.');
  const limit = otpRequestLimit(mobile, ip);
  if (limit.limited) throw new AuthError('otp', otpLimitMessage(limit.scope, limit.minutesLeft));
  const code = String(Math.floor(100000 + Math.random() * 900000));
  const ts = now();
  db().run('UPDATE otp_code SET consumed_at = ? WHERE mobile = ? AND consumed_at IS NULL', [ts, mobile]);
  db().run(
    'INSERT INTO otp_code (mobile, code_hash, expires_at, created_at) VALUES (?, ?, ?, ?)',
    [mobile, hashCode(code), new Date(Date.now() + OTP_TTL_MS).toISOString(), ts],
  );
  audit({ actorId: null, action: 'auth.otp_requested', entityKind: 'mobile', method: 'mobile', details: { mobile }, ip });
  if (config.sms.configured) {
    try {
      const res = await fetch(config.sms.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${config.sms.apiKey}` },
        body: JSON.stringify({ to: mobile, message: `کد ورود شما: ${code}`, sender: config.sms.sender }),
      });
      if (!res.ok) return { channel: 'sms', sent: false, error: 'ارسال پیامک ناموفق بود.' };
      return { channel: 'sms', sent: true };
    } catch {
      return { channel: 'sms', sent: false, error: 'ارسال پیامک ناموفق بود.' };
    }
  }
  // شبیه‌ساز توسعه: بدون کلید سرویس، کد در پاسخ برگردانده می‌شود تا جریان قابل آزمون باشد.
  return { channel: 'simulator', sent: true, devCode: code };
}

export function verifyOtp(mobileRaw: string, codeRaw: string, ip: string | null = null): { user: UserRow; isNew: boolean } {
  const mobile = normalizeMobile(mobileRaw);
  const code = String(codeRaw ?? '').replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).trim();
  const limit = otpVerifyLimit(mobile, ip);
  if (limit.limited) throw new AuthError('otp', otpLimitMessage(limit.scope, limit.minutesLeft));
  const row = db()
    .query<{ id: number; code_hash: string; attempts: number; expires_at: string }, [string]>(
      'SELECT id, code_hash, attempts, expires_at FROM otp_code WHERE mobile = ? AND consumed_at IS NULL ORDER BY id DESC LIMIT 1',
    )
    .get(mobile);
  if (!row) throw new AuthError('otp', 'کدی برای این شماره ثبت نشده است.');
  if (row.attempts >= OTP_MAX_ATTEMPTS) throw new AuthError('otp', 'تعداد تلاش بیش از حد مجاز است. کد جدید بگیرید.');
  if (new Date(row.expires_at).getTime() <= Date.now()) throw new AuthError('otp', 'کد منقضی شده است.');
  if (row.code_hash !== hashCode(code)) {
    db().run('UPDATE otp_code SET attempts = attempts + 1 WHERE id = ?', [row.id]);
    audit({ actorId: null, action: 'auth.otp_failed', entityKind: 'mobile', method: 'mobile', details: { mobile }, ip });
    const after = otpVerifyLimit(mobile, ip);
    throw new AuthError(
      'otp',
      after.limited ? otpLimitMessage(after.scope, after.minutesLeft) : 'کد وارد شده صحیح نیست.',
    );
  }
  db().run('UPDATE otp_code SET consumed_at = ? WHERE id = ?', [now(), row.id]);
  const existing = findUserByMobile(mobile) ?? findByIdentity('mobile', mobile);
  if (existing) {
    ensureLoginAllowed(existing);
    attachIdentity(existing.id, 'mobile', mobile);
    return { user: existing, isNew: false };
  }
  const created = requestNewAccount({ fullName: `کاربر ${mobile}`, mobile, provider: 'mobile', subject: mobile });
  ensureLoginAllowed(created);
  return { user: created, isNew: true };
}

// ---------------- ورود با گوگل ----------------
export function googleAuthUrl(state: string): string | null {
  if (!config.google.configured) return null;
  const params = new URLSearchParams({
    client_id: config.google.clientId,
    redirect_uri: config.google.redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    access_type: 'online',
    prompt: 'select_account',
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export async function exchangeGoogleCode(code: string): Promise<{ email: string; name: string; sub: string }> {
  if (!config.google.configured) throw new AuthError('google', 'ورود با گوگل پیکربندی نشده است.');
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: config.google.clientId,
      client_secret: config.google.clientSecret,
      redirect_uri: config.google.redirectUri,
      grant_type: 'authorization_code',
    }),
  });
  if (!tokenRes.ok) throw new AuthError('google', 'تبادل کد گوگل ناموفق بود.');
  const tokens = (await tokenRes.json()) as { access_token?: string; id_token?: string };
  if (!tokens.access_token) throw new AuthError('google', 'توکن گوگل دریافت نشد.');
  const infoRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { authorization: `Bearer ${tokens.access_token}` },
  });
  if (!infoRes.ok) throw new AuthError('google', 'دریافت اطلاعات کاربر گوگل ناموفق بود.');
  const info = (await infoRes.json()) as { email?: string; name?: string; sub?: string };
  if (!info.email || !info.sub) throw new AuthError('google', 'ایمیل گوگل در دسترس نیست.');
  return { email: info.email.toLowerCase(), name: info.name ?? info.email, sub: info.sub };
}

/** ورود شبیه‌سازی‌شده گوگل برای محیط بدون کلید */
export function simulatedGoogleLogin(email: string, name?: string): { user: UserRow } {
  if (config.google.configured) throw new AuthError('google', 'حالت شبیه‌ساز در دسترس نیست؛ سرویس گوگل پیکربندی شده است.');
  const subject = email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(subject)) throw new AuthError('google', 'ایمیل معتبر نیست.');
  let user = findByIdentity('google', subject);
  if (!user) {
    user = requestNewAccount({ fullName: name || subject, email: subject, provider: 'google', subject });
  }
  ensureLoginAllowed(user);
  attachIdentity(user.id, 'google', subject);
  return { user };
}
