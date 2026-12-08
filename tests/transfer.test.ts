import { describe, expect, test, beforeEach } from 'bun:test';
import { seededDatabase, login, ids, latestPendingApproval } from './helpers';
import { db } from '../src/db';

beforeEach(async () => {
  await seededDatabase();
});

function feeFields(over: Record<string, string> = {}) {
  const i = ids();
  return {
    source_item_id: String(i.item('USD')),
    source_market_id: String(i.market('TEHRAN')),
    dest_item_id: String(i.item('USD')),
    dest_market_id: String(i.market('DUBAI')),
    fee_type: 'fixed',
    fixed_amount: '20',
    fee_currency_item_id: String(i.item('USD')),
    percent: '',
    change_reason: '',
    mode: 'submit',
    form_ref: crypto.randomUUID(),
    idempotency_key: crypto.randomUUID(),
    ...over,
  };
}

describe('کارمزد حواله', () => {
  test('کارمزد ثابت و درصدی مسیر دلار تهران ← دلار دبی با گردش تأیید', async () => {
    const routeId = ids().route('TEHRAN', 'DUBAI');
    const operator = await login('operator', 'Operator@12345');
    const form = await operator.get('/transfers/new');
    expect(form.status).toBe(200);
    expect(form.text).toContain('ارز مبدأ');
    expect(form.text).toContain('بازار مقصد');

    const percentSubmit = await operator.post('/transfers/fees/' + routeId, feeFields({
      fee_type: 'percent',
      percent: '1.25',
      fixed_amount: '',
      fee_currency_item_id: '',
      change_reason: 'افزایش کارمزد درصدی',
      mode: 'submit',
    }));
    expect(percentSubmit.status).toBe(303);

    const pending = latestPendingApproval()!;
    const approver = await login('approver', 'Approver@12345');
    const approved = await approver.postFollow(`/approvals/${pending.id}/approve`, { idempotency_key: crypto.randomUUID() });
    expect(approved.status).toBe(200);

    const api = await approver.get(`/api/transfer-routes/${routeId}`);
    const data = JSON.parse(api.text);
    expect(data.current.type).toBe('percent');
    expect(data.current.percent).toBe(1.25);
    expect(data.current.base).toBe('source_send_amount');
    expect(data.source.market).toBe('تهران');
    expect(data.destination.market).toBe('دبی');

    // نسخه منتشرشده قبلی (ثابت) در تاریخچه حفظ می‌شود
    expect(data.history.some((h: { type: string }) => h.type === 'fixed')).toBe(true);

    const rows = db()
      .query<{ fee_type: string; percent_bp: number | null; fixed_amount: number | null }, [number]>(
        'SELECT fee_type, percent_bp, fixed_amount FROM transfer_fee_version WHERE route_id = ? ORDER BY version_number',
      )
      .all(routeId);
    expect(rows[0]!.fee_type).toBe('fixed');
    expect(rows[0]!.percent_bp).toBeNull();
    expect(rows[1]!.fee_type).toBe('percent');
    expect(rows[1]!.fixed_amount).toBeNull();
    expect(rows[1]!.percent_bp).toBe(125);
  });

  test('مسیر معکوس مستقل است و تغییر یکی دیگری را تغییر نمی‌دهد', async () => {
    const forward = ids().route('TEHRAN', 'DUBAI');
    const reverse = ids().route('DUBAI', 'TEHRAN');
    expect(forward).not.toBe(reverse);

    const admin = await login('admin', 'Admin@12345');
    const before = JSON.parse((await admin.get(`/api/transfer-routes/${reverse}`)).text);
    expect(before.current.type).toBe('percent');
    expect(before.current.percent).toBe(0.75);

    const publishFixed = await admin.post(`/transfers/fees/${forward}`, feeFields({
      fee_type: 'fixed',
      fixed_amount: '250000',
      fee_currency_item_id: String(ids().item('IRT')),
      change_reason: 'کارمزد ثابت جدید',
      mode: 'direct',
      direct_reason: 'تصمیم مدیریتی',
    }));
    expect(publishFixed.status).toBe(303);

    const after = JSON.parse((await admin.get(`/api/transfer-routes/${reverse}`)).text);
    expect(after.current.type).toBe('percent');
    expect(after.current.percent).toBe(0.75);

    const forwardData = JSON.parse((await admin.get(`/api/transfer-routes/${forward}`)).text);
    expect(forwardData.current.type).toBe('fixed');
    expect(forwardData.current.amount).toBe(250000);
    expect(forwardData.current.currency).toBe('تومان');
    expect(forwardData.reverse_route_id).toBe(reverse);

    // دو جهت، دو موجودیت مستقل در پایگاه‌داده
    const idsInDb = db()
      .query<{ source_market_id: number; dest_market_id: number }, [number, number]>(
        'SELECT source_market_id, dest_market_id FROM transfer_route WHERE id IN (?, ?) ORDER BY id',
      )
      .all(forward, reverse);
    expect(idsInDb[0]!.source_market_id).toBe(idsInDb[1]!.dest_market_id);
    expect(idsInDb[0]!.dest_market_id).toBe(idsInDb[1]!.source_market_id);
  });

  test('در هر نسخه دقیقاً یک نوع کارمزد پذیرفته می‌شود', async () => {
    const admin = await login('admin', 'Admin@12345');
    const forward = ids().route('TEHRAN', 'DUBAI');
    const res = await admin.post(`/transfers/fees/${forward}`, feeFields({
      fee_type: 'fixed',
      fixed_amount: '30',
      percent: '2',
      mode: 'direct',
      direct_reason: 'آزمون اعتبارسنجی',
      change_reason: 'اعتبارسنجی',
    }));
    expect(res.status).toBe(303);
    const row = db()
      .query<{ fee_type: string; percent_bp: number | null; fixed_amount: number }, [number]>(
        `SELECT fee_type, percent_bp, fixed_amount FROM transfer_fee_version WHERE route_id = ? ORDER BY version_number DESC LIMIT 1`,
      )
      .get(forward)!;
    expect(row.fee_type).toBe('fixed');
    expect(row.percent_bp).toBeNull();
    expect(row.fixed_amount).toBe(300000);

    const bad = await admin.post(`/transfers/fees/${forward}`, feeFields({
      fee_type: 'percent',
      percent: '',
      fixed_amount: '',
      change_reason: '',
      mode: 'direct',
      direct_reason: 'بدون مقدار',
    }));
    expect(bad.status).toBe(400);
    expect(bad.text).toContain('درصد کارمزد');
  });

  test('مسیر با دو ارز متفاوت تا تصمیم O-02 غیرفعال است', async () => {
    const operator = await login('operator', 'Operator@12345');
    const res = await operator.post('/transfers/new', {
      source_item_id: String(ids().item('USD')),
      source_market_id: String(ids().market('TEHRAN')),
      dest_item_id: String(ids().item('EUR')),
      dest_market_id: String(ids().market('DUBAI')),
      fee_type: 'fixed',
      fixed_amount: '10',
      fee_currency_item_id: String(ids().item('USD')),
      percent: '',
      mode: 'submit',
      change_reason: '',
      form_ref: crypto.randomUUID(),
      idempotency_key: crypto.randomUUID(),
    });
    expect(res.status).toBe(400);
    expect(res.text).toContain('O-02');
  });

  test('خروجی حواله فقط کارمزد منتشرشده را نشان می‌دهد و قیمت تبدیل ندارد (D-03)', async () => {
    const viewer = await login('viewer', 'Viewer@12345');
    const forward = ids().route('TEHRAN', 'DUBAI');
    const api = await viewer.get(`/api/transfer-routes/${forward}`);
    const data = JSON.parse(api.text);
    expect(data.note).toContain('قیمت تبدیل');
    expect(data.current).toHaveProperty('type');
    const keys = Object.keys(data.current);
    expect(keys).not.toContain('destination_amount');
    expect(keys).not.toContain('converted_amount');
    expect(keys).not.toContain('amount_received');

    const page = await viewer.get(`/transfers/${forward}`);
    expect(page.status).toBe(200);
    expect(page.text).toContain('کارمزد');
    expect(page.text).toContain('مبلغ دریافتی مقصد');
  });

  test('پیشنهاد کارمزد تا تأیید مقدار منتشرشده را تغییر نمی‌دهد', async () => {
    const operator = await login('operator', 'Operator@12345');
    const forward = ids().route('TEHRAN', 'DUBAI');
    await operator.post(`/transfers/fees/${forward}`, feeFields({
      fee_type: 'fixed',
      fixed_amount: '5',
      change_reason: 'پیشنهاد کارمزد کمتر',
    }));
    const viewer = await login('viewer', 'Viewer@12345');
    const data = JSON.parse((await viewer.get(`/api/transfer-routes/${forward}`)).text);
    expect(data.current.amount).toBe(15);
    expect(latestPendingApproval()).not.toBeNull();
  });
});
