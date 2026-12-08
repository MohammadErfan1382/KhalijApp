import { describe, expect, test, beforeEach } from 'bun:test';
import { seededDatabase, login, ids, cashFormFields, auditActions } from './helpers';
import { db } from '../src/db';

beforeEach(async () => {
  await seededDatabase();
});

describe('کنترل دسترسی', () => {
  test('مشاهده‌کننده بیرونی فقط نرخ‌های فعال‌شده و در دامنه خودش را می‌بیند', async () => {
    const external = await login('external', 'External@12345');
    const me = JSON.parse((await external.get('/api/me')).text);
    expect(me.audience).toBe('external');

    const api = await external.get('/api/cash-rates');
    expect(api.status).toBe(200);
    const items = JSON.parse(api.text).items as { market: string; item: string; id: number }[];
    expect(items.length).toBe(2);
    expect(items.every((i) => ['تهران', 'دبی'].includes(i.market))).toBe(true);
    const northId = ids().rate('USD', 'IRAQ_NORTH');
    expect(items.some((i) => i.id === northId)).toBe(false);

    const list = await external.get('/view');
    expect(list.status).toBe(200);
    expect(list.text).not.toContain('شمال عراق');
  });

  test('دسترسی مستقیم به نرخ داخلی از API و صفحه نمودار رد می‌شود', async () => {
    const external = await login('external', 'External@12345');
    const northId = ids().rate('USD', 'IRAQ_NORTH');

    const api = await external.get(`/api/cash-rates/${northId}`);
    expect(api.status).toBe(403);
    expect(JSON.parse(api.text).error).toBeTruthy();

    const chart = await external.get(`/view/cash/${northId}`);
    expect(chart.status).toBe(403);

    const history = await external.get(`/api/cash-rates/${northId}/history`);
    expect([403, 404]).toContain(history.status);

    expect(auditActions()).toContain('access.denied');
  });

  test('مسیر حواله غیرعمومی برای مشاهده‌کننده بیرونی قابل دسترسی نیست', async () => {
    const external = await login('external', 'External@12345');
    const forward = ids().route('TEHRAN', 'DUBAI');
    const reverse = ids().route('DUBAI', 'TEHRAN');
    expect((await external.get(`/api/transfer-routes/${forward}`)).status).toBe(200);
    expect((await external.get(`/api/transfer-routes/${reverse}`)).status).toBe(403);
    expect((await external.get(`/transfers/${reverse}`)).status).toBe(403);
    const list = await external.get('/transfers');
    expect(list.status).toBe(200);
    expect(list.text).toContain('دلار آمریکا');
  });

  test('محدودیت صریح فردی بر مجوز نقش اولویت دارد (A-03)', async () => {
    const admin = await login('admin', 'Admin@12345');
    const operatorId = ids().user('operator');
    const tehran = ids().market('TEHRAN');

    const denied = await admin.postFollow(`/admin/users/${operatorId}/scopes`, {
      scope_type: 'market',
      scope_id: `market:${tehran}`,
      can_view: '0',
      is_external: '',
    });
    expect(denied.status).toBe(200);
    expect(denied.text).toContain('محدودیت صریح');

    const operator = await login('operator', 'Operator@12345');
    const blocked = await operator.post('/rates/new', cashFormFields({ price: '999000', change_reason: 'آزمون محدودیت' }));
    expect(blocked.status).toBe(400);
    expect(blocked.text).toContain('محدودیت صریح');

    // تبدیل محدودیت به اجازه صریح، دسترسی را برمی‌گرداند
    const cleared = await admin.postFollow(`/admin/users/${operatorId}/scopes`, {
      scope_type: 'market',
      scope_id: `market:${tehran}`,
      can_view: '1',
      is_external: '',
    });
    expect(cleared.status).toBe(200);
    const ok = await operator.post('/rates/new', cashFormFields({ price: '999000', change_reason: 'پس از رفع محدودیت' }));
    expect(ok.status).toBe(303);
  });

  test('دسترسی پیش‌فرض بسته است: نقش بدون دامنه دسترسی ندارد (D-09)', async () => {
    const admin = await login('admin', 'Admin@12345');
    await admin.postFollow('/admin/users', {
      full_name: 'اپراتور بدون دامنه',
      username: 'noscope',
      password: 'NoScope@12345',
      mobile: '',
      email: '',
      role_code: 'rate_operator',
    });
    const user = await login('noscope', 'NoScope@12345');
    const form = await user.get('/rates/new');
    expect(form.status).toBe(200);
    expect(form.text).not.toContain('تهران');

    const res = await user.post('/rates/new', cashFormFields({ price: '888000' }));
    expect(res.status).toBe(400);
    expect(res.text).toContain('اجازه ثبت');

    const list = await user.get('/view');
    expect(list.text).toContain('نرخی در دامنه دسترسی شما نیست');
  });

  test('غیرفعال‌سازی حساب حتی نشست فعال را قطع می‌کند', async () => {
    const external = await login('external', 'External@12345');
    expect((await external.get('/api/me')).status).toBe(200);
    const externalId = ids().user('external');

    const admin = await login('admin', 'Admin@12345');
    const disabled = await admin.postFollow(`/admin/users/${externalId}/status`, {
      action: 'disable',
      reason: 'پایان دسترسی پایلوت',
    });
    expect(disabled.status).toBe(200);

    const after = await external.get('/api/me');
    expect(after.status).toBe(303);
    expect(after.location).toContain('/login');
    const sessions = db()
      .query<{ revoked_at: string | null }, [number]>('SELECT revoked_at FROM session WHERE user_id = ?')
      .all(externalId);
    expect(sessions.length).toBeGreaterThan(0);
    expect(sessions.every((s) => s.revoked_at !== null)).toBe(true);
    expect(auditActions()).toContain('user.disabled');
  });

  test('ادمین می‌تواند منشأ دسترسی نهایی هر کاربر را ببیند', async () => {
    const admin = await login('admin', 'Admin@12345');
    const page = await admin.get(`/admin/users/${ids().user('operator')}`);
    expect(page.status).toBe(200);
    expect(page.text).toContain('بررسی دسترسی نهایی و منشأ آن');
    expect(page.text).toContain('دامنه فردی');
    expect(page.text).toContain('نقش rate_operator');
  });

  test('مشاهده‌کننده بدون مجوز تأیید به صف دسترسی ندارد', async () => {
    const viewer = await login('viewer', 'Viewer@12345');
    const res = await viewer.get('/approvals');
    expect(res.status).toBe(303);
    expect(res.location).toContain('/');
  });

  test('نشست غیرفعال‌شده در درخواست بعدی نرخ را افشا نمی‌کند', async () => {
    const external = await login('external', 'External@12345');
    const admin = await login('admin', 'Admin@12345');
    await admin.postFollow(`/admin/users/${ids().user('external')}/status`, { action: 'disable', reason: 'آزمون' });
    const res = await external.get('/view');
    expect(res.status).toBe(303);
    expect(res.text).not.toContain('دلار');
  });
});
