import { describe, expect, test, beforeEach } from 'bun:test';
import {
  seededDatabase,
  login,
  ids,
  cashFormFields,
  latestPendingApproval,
  publishedPrice,
  countPublished,
  auditActions,
} from './helpers';
import { db } from '../src/db';

beforeEach(async () => {
  await seededDatabase();
});

describe('گردش نرخ نقدی', () => {
  test('ثبت با موبایل، ارسال، تأیید و مشاهده نسخه جدید پس از انتشار', async () => {
    const rateId = ids().rate('USD', 'TEHRAN');
    expect(publishedPrice(rateId)).toBe(100000);

    const operator = await login('operator', 'Operator@12345');
    const form = await operator.get('/rates/new');
    expect(form.status).toBe(200);
    expect(form.text).toContain('ثبت نرخ نقدی');

    const fields = cashFormFields({
      price: '105000',
      change_reason: 'افزایش نرخ بازار',
      mode: 'submit',
    });
    const submitted = await operator.post('/rates/new', fields);
    expect(submitted.status).toBe(303);
    expect(submitted.location).toContain('/approvals');

    const pending = latestPendingApproval();
    expect(pending).not.toBeNull();

    // تا انتشار، مشاهده‌کننده نسخه قبلی را می‌بیند
    const viewer = await login('viewer', 'Viewer@12345');
    const beforeList = await viewer.get('/api/cash-rates');
    const beforeItem = JSON.parse(beforeList.text).items.find((i: { id: number }) => i.id === rateId);
    expect(beforeItem.price).toBe(100000);
    expect(beforeItem.version).toBe(1);

    const approver = await login('approver', 'Approver@12345');
    const queuePage = await approver.get('/approvals');
    expect(queuePage.status).toBe(200);
    expect(queuePage.text).toContain('دلار آمریکا');

    const approved = await approver.postFollow(`/approvals/${pending!.id}/approve`, {
      idempotency_key: crypto.randomUUID(),
      reason: 'تأیید شد',
    });
    expect(approved.status).toBe(200);

    expect(publishedPrice(rateId)).toBe(105000);
    expect(countPublished(rateId)).toBe(1);

    const after = await viewer.get(`/api/cash-rates/${rateId}`);
    const payload = JSON.parse(after.text);
    expect(payload.current.price).toBe(105000);
    expect(payload.current.version).toBe(2);
    expect(payload.history.length).toBe(2);

    const detail = await viewer.get(`/view/cash/${rateId}`);
    expect(detail.status).toBe(200);
    expect(detail.text).toContain('105,000');
    expect(auditActions()).toContain('cash_rate.published');

    // تأیید دوباره نسخه تکراری نمی‌سازد
    const again = await approver.postFollow(`/approvals/${pending!.id}/approve`, {
      idempotency_key: crypto.randomUUID(),
    });
    expect(again.status).toBe(200);
    expect(countPublished(rateId)).toBe(1);
  });

  test('جدایی ارسال‌کننده و تأییدکننده در مسیر عادی (A-05)', async () => {
    const approver = await login('approver', 'Approver@12345');
    await approver.post('/rates/new', cashFormFields({ price: '106000', change_reason: 'پیشنهاد مدیر' }));
    const pending = latestPendingApproval()!;

    const self = await approver.postFollow(`/approvals/${pending.id}/approve`, { idempotency_key: crypto.randomUUID() });
    expect(self.text).toContain('ارسال‌کننده و تأییدکننده');

    const admin = await login('admin', 'Admin@12345');
    const byAdmin = await admin.postFollow(`/approvals/${pending.id}/approve`, { idempotency_key: crypto.randomUUID() });
    expect(byAdmin.status).toBe(200);
    expect(publishedPrice(ids().rate('USD', 'TEHRAN'))).toBe(106000);
  });

  test('برگشت پیشنهاد با دلیل، نرخ جاری را تغییر نمی‌دهد', async () => {
    const rateId = ids().rate('USD', 'TEHRAN');
    const operator = await login('operator', 'Operator@12345');
    await operator.post('/rates/new', cashFormFields({ price: '107000', change_reason: 'آزمون برگشت' }));
    const pending = latestPendingApproval()!;

    const approver = await login('approver', 'Approver@12345');
    const returned = await approver.postFollow(`/approvals/${pending.id}/return`, { reason: 'مقدار با بازار هم‌خوان نیست' });
    expect(returned.status).toBe(200);
    expect(returned.text).toContain('برگشت');

    expect(publishedPrice(rateId)).toBe(100000);
    const version = db()
      .query<{ status: string }, [number]>('SELECT status FROM cash_rate_version WHERE id = ?')
      .get(pending.version_id);
    expect(version?.status).toBe('returned');
    expect(auditActions()).toContain('approval.returned');
  });

  test('انتشار مستقیم توسط مدیر و ادمین با سابقه حسابرسی', async () => {
    const rateId = ids().rate('USD', 'TEHRAN');
    const approver = await login('approver', 'Approver@12345');
    const direct = await approver.post('/rates/new', cashFormFields({
      price: '108000',
      change_reason: 'اصلاح فوری',
      mode: 'direct',
      direct_reason: 'تصمیم مدیریتی در ساعات پرترافیک',
    }));
    expect(direct.status).toBe(303);
    expect(publishedPrice(rateId)).toBe(108000);
    expect(
      db().query<{ c: number }, [number]>('SELECT COUNT(*) AS c FROM approval_request WHERE entity_id = ?').get(rateId)!.c,
    ).toBe(0);

    const version = db()
      .query<{ publish_method: string; direct_reason: string }, [number]>(
        `SELECT publish_method, direct_reason FROM cash_rate_version WHERE rate_id = ? AND status = 'published'`,
      )
      .get(rateId)!;
    expect(version.publish_method).toBe('direct');
    expect(version.direct_reason).toContain('تصمیم مدیریتی');

    const admin = await login('admin', 'Admin@12345');
    const adminDirect = await admin.post('/rates/new', cashFormFields({
      price: '109000',
      change_reason: 'اصلاح ادمین',
      mode: 'direct',
      direct_reason: 'بازبینی ادمین',
    }));
    expect(adminDirect.status).toBe(303);
    expect(publishedPrice(rateId)).toBe(109000);
    expect(auditActions().filter((a) => a === 'cash_rate.direct_publish').length).toBeGreaterThanOrEqual(2);
  });

  test('اصلاح نسخه‌ای: نسخه جدید، دلیل، پیوند و حفظ تاریخچه', async () => {
    const rateId = ids().rate('USD', 'TEHRAN');
    const oldVersionId = db()
      .query<{ id: number }, [number]>(`SELECT id FROM cash_rate_version WHERE rate_id = ? AND status = 'published'`)
      .get(rateId)!.id;

    const operator = await login('operator', 'Operator@12345');
    const revisePage = await operator.get(`/rates/${rateId}/revise`);
    expect(revisePage.status).toBe(200);
    expect(revisePage.text).toContain('اصلاح نرخ با نسخه جدید');

    const submitted = await operator.post(`/rates/${rateId}/revise`, {
      base_amount: '1',
      price: '110000',
      change_reason: 'اصلاح پس از بازبینی بازار',
      mode: 'submit',
      form_ref: crypto.randomUUID(),
      idempotency_key: crypto.randomUUID(),
    });
    expect(submitted.status).toBe(303);

    const pending = latestPendingApproval()!;
    const approver = await login('approver', 'Approver@12345');
    await approver.postFollow(`/approvals/${pending.id}/approve`, { idempotency_key: crypto.randomUUID(), reason: 'اصلاح پذیرفته شد' });

    const versions = db()
      .query<{ id: number; status: string; supersedes_id: number | null; change_reason: string }, [number]>(
        'SELECT id, status, supersedes_id, change_reason FROM cash_rate_version WHERE rate_id = ? ORDER BY version_number',
      )
      .all(rateId);
    expect(versions.length).toBe(2);
    expect(versions[0]!.status).toBe('superseded');
    expect(versions[0]!.change_reason).toContain('داده نمونه');
    expect(versions[1]!.status).toBe('published');
    expect(versions[1]!.supersedes_id).toBe(versions[0]!.id);
    expect(versions[1]!.change_reason).toContain('اصلاح پس از بازبینی');
    expect(publishedPrice(rateId)).toBe(110000);
    expect(versions[0]!.id).toBe(oldVersionId);
    // نسخه قبلی حفظ می‌شود و در نمودار/تاریخچه می‌ماند
    expect(versions.length).toBeGreaterThan(1);
  });

  test('تعارض: پیشنهاد قدیمی پس از انتشار نسخه جدیدتر جایگزین نرخ جاری نمی‌شود', async () => {
    const rateId = ids().rate('USD', 'TEHRAN');
    const operator = await login('operator', 'Operator@12345');
    await operator.post('/rates/new', cashFormFields({ price: '120000', change_reason: 'پیشنهاد قدیمی' }));
    const stale = latestPendingApproval()!;

    const admin = await login('admin', 'Admin@12345');
    await admin.post('/rates/new', cashFormFields({
      price: '121000',
      change_reason: 'انتشار مستقیم جدیدتر',
      mode: 'direct',
      direct_reason: 'به‌روزرسانی فوری پس از ارسال پیشنهاد',
    }));
    expect(publishedPrice(rateId)).toBe(121000);

    const approver = await login('approver', 'Approver@12345');
    const conflict = await approver.postFollow(`/approvals/${stale.id}/approve`, { idempotency_key: crypto.randomUUID() });
    expect(conflict.status).toBe(200);
    expect(conflict.text).toContain('تعارض');

    expect(publishedPrice(rateId)).toBe(121000);
    const request = db()
      .query<{ status: string }, [number]>('SELECT status FROM approval_request WHERE id = ?')
      .get(stale.id);
    expect(request?.status).toBe('superseded');
    expect(auditActions()).toContain('approval.conflict');
  });

  test('تکرار درخواست پس از قطع اینترنت نسخه تکراری نمی‌سازد', async () => {
    const rateId = ids().rate('USD', 'TEHRAN');
    const operator = await login('operator', 'Operator@12345');
    const key = crypto.randomUUID();
    const fields = cashFormFields({ price: '111000', change_reason: 'تکرار شبکه', idempotency_key: key });

    const first = await operator.post('/rates/new', fields);
    const second = await operator.post('/rates/new', fields);
    expect(first.status).toBe(303);
    expect(second.status).toBe(303);

    const count = db()
      .query<{ c: number }, [number]>('SELECT COUNT(*) AS c FROM cash_rate_version WHERE rate_id = ?')
      .get(rateId)!.c;
    expect(count).toBe(2); // یک نسخه نمونه + یک نسخه جدید (بدون تکرار)
    expect(latestPendingApproval()).not.toBeNull();

    const admin = await login('admin', 'Admin@12345');
    const directKey = crypto.randomUUID();
    const directFields = cashFormFields({
      price: '112000',
      change_reason: 'انتشار تکراری',
      mode: 'direct',
      direct_reason: 'آزمون تکرار',
      idempotency_key: directKey,
    });
    await admin.post('/rates/new', directFields);
    await admin.post('/rates/new', directFields);
    expect(
      db().query<{ c: number }, [number]>('SELECT COUNT(*) AS c FROM cash_rate_version WHERE rate_id = ?').get(rateId)!.c,
    ).toBe(count + 1);
  });

  test('نرخ مستقل شمال و جنوب عراق', async () => {
    const admin = await login('admin', 'Admin@12345');
    const north = ids().market('IRAQ_NORTH');
    const south = ids().market('IRAQ_SOUTH');
    for (const [market, price] of [
      [north, '1450'],
      [south, '1330'],
    ] as [number, string][]) {
      const res = await admin.post('/rates/new', {
        item_id: String(ids().item('USD')),
        market_id: String(market),
        unit_id: String(ids().unit('USD', 'unit')),
        quote_item_id: String(ids().item('IQD')),
        rate_type: 'buy',
        base_amount: '1',
        price,
        change_reason: 'به‌روزرسانی بازار عراق',
        mode: 'direct',
        direct_reason: 'ثبت مستقیم ادمین',
        form_ref: crypto.randomUUID(),
        idempotency_key: crypto.randomUUID(),
      });
      expect(res.status).toBe(303);
    }
    const api = await admin.get('/api/cash-rates');
    const items = JSON.parse(api.text).items as { id: number; market: string; price: number }[];
    const northItem = items.find((i) => i.market === 'شمال عراق')!;
    const southItem = items.find((i) => i.market === 'جنوب عراق')!;
    expect(northItem.price).toBe(1450);
    expect(southItem.price).toBe(1330);
    expect(northItem.id).not.toBe(southItem.id);
  });

  test('ثبت نرخ هر گرم طلای ۱۸ عیار', async () => {
    const admin = await login('admin', 'Admin@12345');
    const res = await admin.post('/rates/new', {
      item_id: String(ids().item('GOLD18')),
      market_id: String(ids().market('TEHRAN')),
      unit_id: String(ids().unit('GOLD18', 'gram')),
      quote_item_id: String(ids().item('IRT')),
      rate_type: 'buy',
      base_amount: '1',
      price: '6600000',
      change_reason: 'نرخ روز طلا',
      mode: 'direct',
      direct_reason: 'ثبت مستقیم ادمین',
      form_ref: crypto.randomUUID(),
      idempotency_key: crypto.randomUUID(),
    });
    expect(res.status).toBe(303);
    const view = await admin.get('/view');
    expect(view.text).toContain('طلای ۱۸ عیار');
    const api = await admin.get('/api/cash-rates?item=' + ids().item('GOLD18'));
    const item = JSON.parse(api.text).items[0];
    expect(item.unit).toBe('گرم');
    expect(item.price).toBe(6600000);
  });

  test('شهر بدون نرخ اختصاصی «بدون نرخ» نمایش می‌دهد و از سطح بالاتر ارث نمی‌برد (A-02)', async () => {
    const admin = await login('admin', 'Admin@12345');
    const baghdad = ids().market('BAGHDAD');
    const res = await admin.get(`/view?market=${baghdad}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('بدون نرخ');
    const api = await admin.get(`/api/cash-rates?market=${baghdad}`);
    expect(JSON.parse(api.text).count).toBe(0);
  });

  test('سنجش زمان انتظار صف و فاصله تأیید تا انتشار', async () => {
    const operator = await login('operator', 'Operator@12345');
    await operator.get('/rates/new');
    await operator.post('/rates/new', cashFormFields({ price: '113000', change_reason: 'آزمون سنجش' }));
    const pending = latestPendingApproval()!;
    const approver = await login('approver', 'Approver@12345');
    await approver.postFollow(`/approvals/${pending.id}/approve`, { idempotency_key: crypto.randomUUID() });

    const timing = db()
      .query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM timing_event WHERE name = 'cash_rate.form_opened'`)
      .get()!.c;
    expect(timing).toBeGreaterThanOrEqual(1);

    const admin = await login('admin', 'Admin@12345');
    const metrics = await admin.get('/admin/metrics');
    expect(metrics.status).toBe(200);
    expect(metrics.text).toContain('انتظار در صف');
    expect(metrics.text).toContain('تصمیم تا انتشار');
    const approval = db()
      .query<{ submitted_at: string; decided_at: string | null }, [number]>(
        'SELECT submitted_at, decided_at FROM approval_request WHERE id = ?',
      )
      .get(pending.id)!;
    expect(approval.decided_at).not.toBeNull();
    expect(new Date(approval.decided_at!).getTime()).toBeGreaterThanOrEqual(new Date(approval.submitted_at).getTime());
  });

  test('مشاهده‌کننده بدون مجوز ثبت نمی‌تواند نرخ ثبت کند', async () => {
    const viewer = await login('viewer', 'Viewer@12345');
    const res = await viewer.post('/rates/new', cashFormFields({ price: '999999' }));
    expect(res.status).toBe(400);
    expect(res.text).toContain('مجوز ثبت');
    expect(publishedPrice(ids().rate('USD', 'TEHRAN'))).toBe(100000);
  });

  test('آستانه قدیمی‌شدن نرخ قابل تنظیم است و نرخ قدیمی علامت می‌خورد', async () => {
    const admin = await login('admin', 'Admin@12345');
    const rateId = ids().rate('USD', 'TEHRAN');
    db().run('UPDATE cash_rate_version SET published_at = ? WHERE rate_id = ? AND status = ?', [
      new Date(Date.now() - 3 * 24 * 3600_000).toISOString(),
      rateId,
      'published',
    ]);
    const before = await admin.get(`/view/cash/${rateId}`);
    expect(before.text).toContain('نرخ قدیمی');

    const saved = await admin.postFollow('/admin/settings', {
      stale_after_minutes: '6000',
      enforce_separation: '1',
      signup_policy: 'invite',
      display_currency: 'تومان',
    });
    expect(saved.status).toBe(200);
    const after = await admin.get(`/view/cash/${rateId}`);
    expect(after.text).not.toContain('نرخ قدیمی');
  });
});
