import { describe, expect, test, beforeEach } from 'bun:test';
import { seededDatabase, login, Client, ids, auditActions } from './helpers';
import { db } from '../src/db';

beforeEach(async () => {
  await seededDatabase();
});

function extractOtp(html: string): string {
  const code = html.match(/کد شما <b class="num">(\d{6})<\/b>/)?.[1];
  if (!code) throw new Error('OTP simulator code not found in page');
  return code;
}

describe('حساب‌ها و ورود', () => {
  test('ورود با نام کاربری و رمز عبور', async () => {
    const client = await login('admin', 'Admin@12345');
    const home = await client.get('/');
    expect(home.status).toBe(200);
    expect(home.text).toContain('ادمین سامانه');

    const me = await client.get('/api/me');
    expect(me.status).toBe(200);
    const data = JSON.parse(me.text);
    expect(data.roles).toContain('admin');
    expect(data.permissions).toContain('admin.manage');
  });

  test('رمز نادرست اجازه ورود نمی‌دهد و رویداد ثبت می‌شود', async () => {
    const client = new Client();
    await client.get('/login');
    const res = await client.post('/login', { username: 'admin', password: 'wrong-password' });
    expect(res.status).toBe(200);
    expect(res.text).toContain('نادرست');
    expect(auditActions()).toContain('auth.login_failed');
  });

  test('ورود با موبایل و کد یک‌بارمصرف با دعوت‌نامه (شبیه‌ساز پیامک)', async () => {
    const admin = await login('admin', 'Admin@12345');
    const invite = await admin.postFollow('/admin/invitations', {
      mobile: '+989121234567',
      email: '',
      role_code: 'viewer_internal',
    });
    expect(invite.status).toBe(200);

    const client = new Client();
    await client.get('/login');
    const otpPage = await client.post('/login/mobile/request', { mobile: '+989121234567' });
    expect(otpPage.status).toBe(200);
    const code = extractOtp(otpPage.text);
    const verified = await client.post('/login/mobile/verify', { mobile: '+989121234567', code });
    expect(verified.status).toBe(303);
    const me = await client.get('/api/me');
    expect(me.status).toBe(200);
    expect(JSON.parse(me.text).roles).toContain('viewer_internal');

    const user = db()
      .query<{ status: string }, [string]>('SELECT status FROM app_user WHERE mobile = ?')
      .get('+989121234567');
    expect(user?.status).toBe('active');
    expect(db().query<{ status: string }, []>('SELECT status FROM invitation').get()?.status).toBe('accepted');
  });

  test('حساب جدید بدون دعوت در انتظار تأیید ادمین می‌ماند و سپس فعال می‌شود', async () => {
    const client = new Client();
    await client.get('/login');
    const first = await client.post('/login/mobile/request', { mobile: '+989129999999' });
    const code = extractOtp(first.text);
    const denied = await client.post('/login/mobile/verify', { mobile: '+989129999999', code });
    expect(denied.status).toBe(200);
    expect(denied.text).toContain('انتظار تأیید');

    const pendingUser = db()
      .query<{ id: number; status: string }, [string]>('SELECT id, status FROM app_user WHERE mobile = ?')
      .get('+989129999999')!;
    expect(pendingUser.status).toBe('pending');

    const admin = await login('admin', 'Admin@12345');
    const activated = await admin.postFollow(`/admin/users/${pendingUser.id}/status`, { action: 'activate' });
    expect(activated.status).toBe(200);

    const second = await client.post('/login/mobile/request', { mobile: '+989129999999' });
    const code2 = extractOtp(second.text);
    const ok = await client.post('/login/mobile/verify', { mobile: '+989129999999', code: code2 });
    expect(ok.status).toBe(303);
    expect((await client.get('/api/me')).status).toBe(200);
  });

  test('ورود با گوگل (شبیه‌ساز) به همان حساب کاربر متصل می‌شود', async () => {
    const admin = await login('admin', 'Admin@12345');
    const created = await admin.postFollow('/admin/users', {
      full_name: 'کاربر گوگل',
      username: 'googleuser',
      password: 'Google@12345',
      mobile: '',
      email: 'googleuser@example.com',
      role_code: 'viewer_internal',
    });
    expect(created.status).toBe(200);

    const client = new Client();
    await client.get('/login');
    const res = await client.post('/login/google/simulate', { email: 'googleuser@example.com', name: 'کاربر گوگل' });
    expect(res.status).toBe(303);
    const me = await client.get('/api/me');
    expect(me.status).toBe(200);
    expect(JSON.parse(me.text).user.username).toBe('googleuser');

    const identities = db()
      .query<{ provider: string }, [number]>('SELECT provider FROM user_identity WHERE user_id = ? ORDER BY provider')
      .all(ids().user('googleuser')!)
      .map((r) => r.provider);
    expect(identities).toContain('password');
    expect(identities).toContain('google');
  });

  test('درخواست بدون توکن CSRF رد می‌شود', async () => {
    const client = new Client();
    await client.get('/login');
    const fd = new FormData();
    fd.set('username', 'admin');
    fd.set('password', 'Admin@12345');
    const res = await client.req('POST', '/login', fd);
    expect(res.status).toBe(403);
  });

  test('خروج از حساب نشست را باطل می‌کند', async () => {
    const client = await login('operator', 'Operator@12345');
    expect((await client.get('/api/me')).status).toBe(200);
    const out = await client.post('/logout', {});
    expect(out.status).toBe(303);
    const after = await client.get('/api/me');
    expect(after.status).toBe(303);
  });
});
