import { get, post, page, redirect, formString, setSessionCookie, isSecure, type Ctx } from '../http';
import {
  AuthError,
  attachIdentity,
  createSession,
  ensureLoginAllowed,
  exchangeGoogleCode,
  findByIdentity,
  findUserByUsername,
  googleAuthUrl,
  loginLock,
  normalizeMobile,
  normalizeUsername,
  recordLoginBlocked,
  requestNewAccount,
  requestOtp,
  revokeSession,
  simulatedGoogleLogin,
  verifyOtp,
  verifyPassword,
} from '../auth';
import { audit } from '../audit';
import { db, now } from '../db';
import { config } from '../config';
import { csrfInput, esc } from '../ui';

function safeNext(raw: string): string {
  const v = raw.trim();
  if (!v.startsWith('/') || v.startsWith('//')) return '/';
  return v;
}

function lockMessage(minutes: number): string {
  return `تلاش‌های ناموفق ورود بیش از حد مجاز است. ${minutes} دقیقه دیگر دوباره تلاش کنید.`;
}

function loginPage(ctx: Ctx, opts: { error?: string; next?: string; otpMobile?: string; otpCode?: string } = {}): Response {
  const next = opts.next ?? safeNext(ctx.query('next'));
  const otp = opts.otpMobile
    ? `<form method="post" action="/login/mobile/verify" class="card">
        ${csrfInput(ctx)}
        <input type="hidden" name="mobile" value="${esc(opts.otpMobile)}">
        <input type="hidden" name="next" value="${esc(next)}">
        <h2>کد تأیید پیامک‌شده</h2>
        <p class="small muted">کد ۶ رقمی ارسال‌شده به ${esc(opts.otpMobile)} را وارد کنید.</p>
        ${opts.otpCode ? `<div class="flash flash-ok">شبیه‌ساز پیامک (بدون کلید سرویس): کد شما <b class="num">${esc(opts.otpCode)}</b></div>` : ''}
        <label for="code">کد یک‌بارمصرف</label>
        <input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" required>
        <button class="btn" type="submit">ورود</button>
      </form>`
    : '';
  const body = `
    ${opts.error ? `<div class="flash flash-err">${esc(opts.error)}</div>` : ''}
    <div class="grid-2">
      <form method="post" action="/login" class="card">
        ${csrfInput(ctx)}
        <input type="hidden" name="next" value="${esc(next)}">
        <h2>ورود با نام کاربری و رمز</h2>
        <label for="username">نام کاربری</label>
        <input id="username" name="username" autocomplete="username" required>
        <label for="password">رمز عبور</label>
        <input id="password" name="password" type="password" autocomplete="current-password" required>
        <button class="btn" type="submit">ورود</button>
      </form>

      <form method="post" action="/login/mobile/request" class="card">
        ${csrfInput(ctx)}
        <input type="hidden" name="next" value="${esc(next)}">
        <h2>ورود با موبایل و کد یک‌بارمصرف</h2>
        <label for="mobile">شماره موبایل</label>
        <input id="mobile" name="mobile" inputmode="tel" placeholder="+98912..." required>
        <button class="btn" type="submit">ارسال کد</button>
        <p class="hint">${config.sms.configured ? 'کد از طریق سرویس پیامک ارسال می‌شود.' : 'سرویس پیامک پیکربندی نشده؛ کد در همین صفحه نمایش داده می‌شود.'}</p>
      </form>
    </div>
    ${otp}
    <div class="card">
      <h2>ورود با حساب گوگل</h2>
      <p class="small muted">${config.google.configured ? 'با حساب گوگل سازمانی وارد شوید.' : 'کلید گوگل پیکربندی نشده؛ حالت شبیه‌ساز برای توسعه فعال است.'}</p>
      <a class="btn ghost" href="/login/google">ادامه با گوگل</a>
    </div>
    <p class="small muted">دسترسی پیش‌فرض بسته است. حساب‌های جدید پس از دعوت یا تأیید ادمین فعال می‌شوند.</p>`;
  return page(ctx, 'ورود به سامانه', body);
}

export function registerAuthRoutes(): void {
  get('/login', (ctx) => {
    if (ctx.user) return redirect('/');
    return loginPage(ctx);
  }, { public: true });

  post('/login', async (ctx) => {
    const username = formString(ctx, 'username');
    const password = formString(ctx, 'password');
    const next = safeNext(formString(ctx, 'next'));
    const locked = loginLock(username, ctx.ip);
    if (locked.locked) {
      recordLoginBlocked({ username, ip: ctx.ip, scope: locked.scope });
      return loginPage(ctx, { error: lockMessage(locked.minutesLeft), next });
    }
    const user = findUserByUsername(username);
    if (!user || !(await verifyPassword(password, user.password_hash))) {
      audit({
        actorId: user?.id ?? null,
        action: 'auth.login_failed',
        method: 'password',
        details: { username: normalizeUsername(username) },
        ip: ctx.ip,
      });
      const after = loginLock(username, ctx.ip);
      return loginPage(ctx, {
        error: after.locked ? lockMessage(after.minutesLeft) : 'نام کاربری یا رمز عبور نادرست است.',
        next,
      });
    }
    try {
      ensureLoginAllowed(user);
    } catch (e) {
      return loginPage(ctx, { error: (e as AuthError).message, next });
    }
    attachIdentity(user.id, 'password', user.username ?? username);
    const session = createSession(user.id, ctx.ip, ctx.req.headers.get('user-agent'));
    audit({ actorId: user.id, action: 'auth.login', method: 'password', ip: ctx.ip });
    const res = redirect(next, { notice: 'خوش آمدید.' });
    setSessionCookie(res, session.token, config.sessionTtlHours * 3600, isSecure(ctx.req));
    return res;
  }, { public: true });

  post('/login/mobile/request', async (ctx) => {
    const mobile = formString(ctx, 'mobile');
    const next = safeNext(formString(ctx, 'next'));
    try {
      const result = await requestOtp(mobile, ctx.ip);
      if (!result.sent) return loginPage(ctx, { error: result.error ?? 'ارسال کد ناموفق بود.', next });
      return loginPage(ctx, { next, otpMobile: normalizeMobile(mobile), otpCode: result.devCode });
    } catch (e) {
      return loginPage(ctx, { error: (e as AuthError).message, next });
    }
  }, { public: true });

  post('/login/mobile/verify', (ctx) => {
    const mobile = formString(ctx, 'mobile');
    const code = formString(ctx, 'code');
    const next = safeNext(formString(ctx, 'next'));
    try {
      const { user, isNew } = verifyOtp(mobile, code, ctx.ip);
      const session = createSession(user.id, ctx.ip, ctx.req.headers.get('user-agent'));
      audit({ actorId: user.id, action: 'auth.login', method: 'mobile', details: { isNew }, ip: ctx.ip });
      const res = redirect(next, { notice: 'ورود با موبایل انجام شد.' });
      setSessionCookie(res, session.token, config.sessionTtlHours * 3600, isSecure(ctx.req));
      return res;
    } catch (e) {
      return loginPage(ctx, { error: (e as AuthError).message, next, otpMobile: mobile });
    }
  }, { public: true });

  get('/login/google', (ctx) => {
    if (ctx.user) return redirect('/');
    const state = crypto.randomUUID();
    const url = googleAuthUrl(state);
    if (!url) {
      return page(ctx, 'ورود با گوگل (شبیه‌ساز)',
        `<form method="post" action="/login/google/simulate" class="card">
          ${csrfInput(ctx)}
          <div class="flash flash-ok">سرویس گوگل پیکربندی نشده است؛ این فرم شبیه‌ساز توسعه است و هویت گوگل را با ایمیل ثبت می‌کند.</div>
          <label for="email">ایمیل گوگل</label>
          <input id="email" name="email" type="email" placeholder="you@example.com" required>
          <label for="name">نام نمایشی</label>
          <input id="name" name="name">
          <button class="btn" type="submit">ورود شبیه‌سازی‌شده</button>
        </form>`);
    }
    const res = new Response(null, { status: 302, headers: { location: url } });
    res.headers.append('set-cookie', `gstate=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600`);
    return res;
  }, { public: true });

  post('/login/google/simulate', (ctx) => {
    try {
      const { user } = simulatedGoogleLogin(formString(ctx, 'email'), formString(ctx, 'name'));
      const session = createSession(user.id, ctx.ip, ctx.req.headers.get('user-agent'));
      audit({ actorId: user.id, action: 'auth.login', method: 'google_simulated', ip: ctx.ip });
      const res = redirect('/', { notice: 'ورود با گوگل (شبیه‌ساز) انجام شد.' });
      setSessionCookie(res, session.token, config.sessionTtlHours * 3600, isSecure(ctx.req));
      return res;
    } catch (e) {
      return page(ctx, 'ورود با گوگل (شبیه‌ساز)', `<div class="flash flash-err">${esc((e as AuthError).message)}</div><a class="btn" href="/login">بازگشت</a>`, false);
    }
  }, { public: true });

  get('/login/google/callback', async (ctx) => {
    const code = ctx.query('code');
    if (!code) return redirect('/login', { error: 'کد گوگل دریافت نشد.' });
    try {
      const info = await exchangeGoogleCode(code);
      const { user } = loginWithGoogleIdentity(info.email, info.name, info.sub);
      const session = createSession(user.id, ctx.ip, ctx.req.headers.get('user-agent'));
      audit({ actorId: user.id, action: 'auth.login', method: 'google', ip: ctx.ip });
      const res = redirect('/', { notice: 'ورود با گوگل انجام شد.' });
      setSessionCookie(res, session.token, config.sessionTtlHours * 3600, isSecure(ctx.req));
      return res;
    } catch (e) {
      return redirect('/login', { error: (e as Error).message });
    }
  }, { public: true });

  post('/logout', (ctx) => {
    const token = (ctx.req.headers.get('cookie') ?? '')
      .split(';')
      .map((p) => p.trim())
      .find((p) => p.startsWith('sid='))
      ?.slice(4);
    if (token) {
      const decoded = decodeURIComponent(token);
      revokeSession(decoded);
      audit({ actorId: ctx.user?.id ?? null, action: 'auth.logout', ip: ctx.ip });
    }
    const res = redirect('/login', { notice: 'از حساب خارج شدید.' });
    res.headers.append('set-cookie', 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    return res;
  });
}

/** اتصال هویت واقعی گوگل به کاربر موجود یا ایجاد حساب در انتظار تأیید */
function loginWithGoogleIdentity(email: string, name: string, sub: string) {
  let user = findByIdentity('google', sub) ?? findByIdentity('google', email.toLowerCase());
  if (!user) user = requestNewAccount({ fullName: name, email, provider: 'google', subject: sub });
  ensureLoginAllowed(user);
  attachIdentity(user.id, 'google', sub);
  if (email) attachIdentity(user.id, 'google', email.toLowerCase());
  return { user };
}

/** ابزار ادمین: فعال‌سازی حساب و ثبت رویداد */
export function activateUser(userId: number, actorId: number, ip: string): void {
  db().run(`UPDATE app_user SET status = 'active', is_active = 1, disabled_at = NULL, disabled_reason = NULL WHERE id = ?`, [userId]);
  audit({ actorId, action: 'user.activated', entityKind: 'user', entityId: userId, ip });
}

export function disableUser(userId: number, actorId: number, reason: string, ip: string): void {
  db().run(`UPDATE app_user SET status = 'disabled', is_active = 0, disabled_at = ?, disabled_reason = ? WHERE id = ?`, [
    now(),
    reason,
    userId,
  ]);
  db().run('UPDATE session SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', [now(), userId]);
  audit({ actorId, action: 'user.disabled', entityKind: 'user', entityId: userId, reason, ip });
}
