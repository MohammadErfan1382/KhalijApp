import { db, migrate, now, openDb, setSetting, closeDb } from './db';
import { PERMISSION_DEFS } from './rbac';
import { hashPassword } from './auth';
import { saveCashVersion, saveFeeVersion } from './workflow';
import type { UserRow } from './db';

type RoleSeed = { code: string; name_fa: string; scope_mode: 'all' | 'granted'; permissions: string[] };

const ROLES: RoleSeed[] = [
  {
    code: 'viewer_internal',
    name_fa: 'مشاهده‌کننده داخلی',
    scope_mode: 'granted',
    permissions: ['cash.view.internal', 'transfer.view.internal'],
  },
  {
    code: 'viewer_external',
    name_fa: 'مشاهده‌کننده بیرونی',
    scope_mode: 'granted',
    permissions: ['cash.view.external', 'transfer.view.external'],
  },
  {
    code: 'rate_operator',
    name_fa: 'ثبت‌کننده نرخ',
    scope_mode: 'granted',
    permissions: ['cash.submit', 'transfer.submit', 'cash.view.internal', 'transfer.view.internal'],
  },
  {
    code: 'rate_publisher',
    name_fa: 'منتشرکننده نرخ',
    scope_mode: 'granted',
    permissions: ['cash.submit', 'transfer.submit', 'cash.view.internal', 'transfer.view.internal'],
  },
  {
    code: 'approver',
    name_fa: 'مدیر تأییدکننده',
    scope_mode: 'all',
    permissions: [
      'cash.view.internal',
      'transfer.view.internal',
      'cash.submit',
      'transfer.submit',
      'cash.approve',
      'transfer.approve',
      'cash.publish.direct',
      'transfer.publish.direct',
      'audit.view',
    ],
  },
  {
    code: 'admin',
    name_fa: 'ادمین',
    scope_mode: 'all',
    permissions: PERMISSION_DEFS.map((p) => p.code),
  },
];

const ITEMS: { kind: string; code: string; name_fa: string; units: { code: string; name_fa: string }[] }[] = [
  { kind: 'fiat', code: 'USD', name_fa: 'دلار آمریکا', units: [{ code: 'unit', name_fa: 'واحد' }] },
  { kind: 'fiat', code: 'EUR', name_fa: 'یورو', units: [{ code: 'unit', name_fa: 'واحد' }] },
  { kind: 'fiat', code: 'AED', name_fa: 'درهم امارات', units: [{ code: 'unit', name_fa: 'واحد' }] },
  { kind: 'fiat', code: 'IRR', name_fa: 'ریال ایران', units: [{ code: 'unit', name_fa: 'واحد' }] },
  { kind: 'fiat', code: 'IRT', name_fa: 'تومان', units: [{ code: 'unit', name_fa: 'واحد' }] },
  { kind: 'fiat', code: 'IQD', name_fa: 'دینار عراق', units: [{ code: 'unit', name_fa: 'واحد' }] },
  { kind: 'crypto', code: 'BTC', name_fa: 'بیت‌کوین', units: [{ code: 'unit', name_fa: 'واحد' }] },
  { kind: 'crypto', code: 'USDT', name_fa: 'تتر', units: [{ code: 'unit', name_fa: 'واحد' }] },
  {
    kind: 'gold',
    code: 'GOLD18',
    name_fa: 'طلای ۱۸ عیار',
    units: [
      { code: 'gram', name_fa: 'گرم' },
      { code: 'mesghal', name_fa: 'مثقال' },
    ],
  },
  {
    kind: 'gold',
    code: 'GOLD24',
    name_fa: 'طلای ۲۴ عیار',
    units: [
      { code: 'gram', name_fa: 'گرم' },
      { code: 'ounce', name_fa: 'اونس' },
    ],
  },
];

export async function seedDatabase(): Promise<void> {
  const existing = db().query<{ c: number }, []>('SELECT COUNT(*) AS c FROM country').get()!.c;
  if (existing > 0) {
    console.log('داده نمونه از قبل وجود دارد؛ برای بازسازی از --reset استفاده کنید.');
    return;
  }

  setSetting('stale_after_minutes', '1440');
  setSetting('enforce_submitter_approver_separation', '1');
  setSetting('signup_policy', 'invite');
  setSetting('display_currency', 'تومان');

  for (const p of PERMISSION_DEFS) {
    db().query('INSERT INTO permission (code, name_fa, category) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(p.code, p.name_fa, p.category);
  }
  const roleIds = new Map<string, number>();
  for (const r of ROLES) {
    const res = db().run('INSERT INTO role (code, name_fa, is_system, scope_mode, created_at) VALUES (?, ?, 1, ?, ?)', [
      r.code,
      r.name_fa,
      r.scope_mode,
      now(),
    ]);
    const id = Number(res.lastInsertRowid);
    roleIds.set(r.code, id);
    for (const p of r.permissions) {
      db().query('INSERT INTO role_permission (role_id, permission_code) VALUES (?, ?) ON CONFLICT DO NOTHING').run(id, p);
    }
  }

  // اقلام و واحدها
  const itemIds = new Map<string, number>();
  const unitIds = new Map<string, number>(); // "GOLD18:gram"
  for (const it of ITEMS) {
    const res = db().run('INSERT INTO item (kind, code, name_fa, active, supports_buy_sell, created_at) VALUES (?, ?, ?, 1, 1, ?)', [
      it.kind,
      it.code,
      it.name_fa,
      now(),
    ]);
    const id = Number(res.lastInsertRowid);
    itemIds.set(it.code, id);
    for (const u of it.units) {
      const ur = db().run('INSERT INTO item_unit (item_id, code, name_fa) VALUES (?, ?, ?)', [id, u.code, u.name_fa]);
      unitIds.set(`${it.code}:${u.code}`, Number(ur.lastInsertRowid));
    }
  }

  // جغرافیا
  const country = (code: string, name: string) =>
    Number(db().run('INSERT INTO country (code, name_fa) VALUES (?, ?)', [code, name]).lastInsertRowid);
  const iran = country('IR', 'ایران');
  const iraq = country('IQ', 'عراق');
  const uae = country('AE', 'امارات متحده عربی');
  const region = (countryId: number, code: string, name: string) =>
    Number(db().run('INSERT INTO region (country_id, code, name_fa) VALUES (?, ?, ?)', [countryId, code, name]).lastInsertRowid);
  const iraqNorth = region(iraq, 'NORTH', 'شمال عراق');
  const iraqSouth = region(iraq, 'SOUTH', 'جنوب عراق');
  const city = (countryId: number, regionId: number | null, code: string, name: string) =>
    Number(db().run('INSERT INTO city (country_id, region_id, code, name_fa) VALUES (?, ?, ?, ?)', [countryId, regionId, code, name]).lastInsertRowid);
  const tehran = city(iran, null, 'THR', 'تهران');
  const dubai = city(uae, null, 'DXB', 'دبی');
  const baghdad = city(iraq, iraqSouth, 'BGW', 'بغداد');
  city(iraq, iraqSouth, 'BSR', 'بصره');
  city(iraq, iraqNorth, 'EBL', 'اربیل');

  // ارتباط ارز فیات و کشور (مستقل از بازار)
  const link = (code: string, countryId: number) =>
    db().query('INSERT INTO fiat_item_country (item_id, country_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(itemIds.get(code)!, countryId);
  for (const c of ['USD', 'EUR', 'AED', 'BTC', 'USDT']) link(c, uae);
  for (const c of ['USD', 'EUR', 'IQD', 'BTC', 'USDT']) link(c, iraq);
  for (const c of ['IRR', 'IRT', 'USD', 'EUR', 'GOLD18', 'GOLD24']) link(c, iran);

  const market = (code: string, name: string, level: string, countryId: number, regionId: number | null, cityId: number | null, quote: string) =>
    Number(
      db().run(
        `INSERT INTO market (code, name_fa, geo_level, country_id, region_id, city_id, default_quote_item_id, active, external_visible, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?)`,
        [code, name, level, countryId, regionId, cityId, itemIds.get(quote) ?? null, now()],
      ).lastInsertRowid,
    );
  const mTehran = market('TEHRAN', 'تهران', 'city', iran, null, tehran, 'IRT');
  const mDubai = market('DUBAI', 'دبی', 'city', uae, null, dubai, 'AED');
  const mNorth = market('IRAQ_NORTH', 'شمال عراق', 'region', iraq, iraqNorth, null, 'IQD');
  const mSouth = market('IRAQ_SOUTH', 'جنوب عراق', 'region', iraq, iraqSouth, null, 'IQD');
  const mIraq = market('IRAQ', 'عراق', 'country', iraq, null, null, 'IQD');
  market('BAGHDAD', 'بغداد', 'city', iraq, iraqSouth, baghdad, 'IQD');
  // تهران و دبی برای نمونه بیرونی فعال می‌شوند
  db().run('UPDATE market SET external_visible = 1 WHERE id IN (?, ?)', [mTehran, mDubai]);

  // کاربران
  const users: {
    username: string;
    name: string;
    password: string;
    roles: string[];
    markets?: number[];
    externalMarkets?: number[];
  }[] = [
    { username: 'admin', name: 'ادمین سامانه', password: 'Admin@12345', roles: ['admin'] },
    { username: 'approver', name: 'مدیر تأییدکننده', password: 'Approver@12345', roles: ['approver'] },
    { username: 'operator', name: 'اپراتور ثبت نرخ', password: 'Operator@12345', roles: ['rate_operator'], markets: [mTehran, mDubai, mNorth] },
    {
      username: 'viewer',
      name: 'مشاهده‌گر داخلی',
      password: 'Viewer@12345',
      roles: ['viewer_internal'],
      markets: [mTehran, mDubai, mNorth, mSouth, mIraq],
    },
    {
      username: 'external',
      name: 'مشاهده‌گر بیرونی',
      password: 'External@12345',
      roles: ['viewer_external'],
      externalMarkets: [mTehran, mDubai],
    },
  ];

  const byUsername = new Map<string, number>();
  for (const u of users) {
    const hash = await hashPassword(u.password);
    const res = db().run(
      `INSERT INTO app_user (username, full_name, password_hash, status, is_active, created_at) VALUES (?, ?, ?, 'active', 1, ?)`,
      [u.username, u.name, hash, now()],
    );
    const id = Number(res.lastInsertRowid);
    byUsername.set(u.username, id);
    db().query(`INSERT INTO user_identity (user_id, provider, subject, created_at) VALUES (?, 'password', ?, ?)`).run(id, u.username, now());
    for (const roleCode of u.roles) {
      db().query('INSERT INTO user_role (user_id, role_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(id, roleIds.get(roleCode)!);
    }
    for (const m of u.markets ?? []) {
      db().query('INSERT INTO user_scope (user_id, scope_type, scope_id, can_view, is_external, granted_at) VALUES (?, ?, ?, 1, 0, ?)').run(
        id,
        'market',
        m,
        now(),
      );
    }
    for (const m of u.externalMarkets ?? []) {
      db().query('INSERT INTO user_scope (user_id, scope_type, scope_id, can_view, is_external, granted_at) VALUES (?, ?, ?, 1, 1, ?)').run(
        id,
        'market',
        m,
        now(),
      );
    }
  }

  // نرخ‌های نمونه با انتشار مستقیم ادمین
  const admin = db().query<UserRow, [number]>('SELECT * FROM app_user WHERE id = ?').get(byUsername.get('admin')!)!;
  const publishCash = (
    item: string,
    marketId: number,
    unit: string,
    quote: string,
    price: string,
    external: boolean,
  ) => {
    const result = saveCashVersion(
      admin,
      {
        itemId: itemIds.get(item)!,
        marketId,
        unitId: unitIds.get(`${item}:${unit}`)!,
        quoteItemId: itemIds.get(quote)!,
        rateType: 'buy',
        baseAmount: '1',
        price,
        changeReason: 'داده نمونه توسعه',
      },
      'direct',
      { directReason: 'داده نمونه توسعه (seed)' },
    );
    if (external) db().run('UPDATE cash_rate SET external_visible = 1 WHERE id = ?', [result.rateId]);
    return result.rateId;
  };

  const usdTehran = publishCash('USD', mTehran, 'unit', 'IRT', '100000', true);
  publishCash('USD', mDubai, 'unit', 'AED', '3.6725', true);
  publishCash('USD', mNorth, 'unit', 'IQD', '1410', false);
  publishCash('USD', mSouth, 'unit', 'IQD', '1320', false);
  publishCash('GOLD18', mTehran, 'gram', 'IRT', '6500000', false);
  publishCash('EUR', mTehran, 'unit', 'IRT', '108000', false);

  const publishFee = (
    sourceItem: string,
    sourceMarket: number,
    destItem: string,
    destMarket: number,
    feeType: 'fixed' | 'percent',
    value: string,
    feeCurrency: string,
    external: boolean,
  ) => {
    const result = saveFeeVersion(
      admin,
      {
        sourceItemId: itemIds.get(sourceItem)!,
        sourceMarketId: sourceMarket,
        destItemId: itemIds.get(destItem)!,
        destMarketId: destMarket,
        feeType,
        fixedAmount: feeType === 'fixed' ? value : null,
        feeCurrencyItemId: feeType === 'fixed' ? itemIds.get(feeCurrency)! : null,
        percent: feeType === 'percent' ? value : null,
        changeReason: 'داده نمونه توسعه',
      },
      'direct',
      { directReason: 'داده نمونه توسعه (seed)' },
    );
    if (external) db().run('UPDATE transfer_route SET external_visible = 1 WHERE id = ?', [result.routeId]);
    return result.routeId;
  };

  const routeTehranDubai = publishFee('USD', mTehran, 'USD', mDubai, 'fixed', '15', 'USD', true);
  const routeDubaiTehran = publishFee('USD', mDubai, 'USD', mTehran, 'percent', '0.75', '', false);

  // دامنه مسیرها: دسترسی حواله بر اساس مسیر جهت‌دار واگذار می‌شود
  const grantRoute = (userId: number | undefined, routeId: number, external = false) => {
    if (!userId) return;
    db().query(
      'INSERT INTO user_scope (user_id, scope_type, scope_id, can_view, is_external, granted_at) VALUES (?, ?, ?, 1, ?, ?) ON CONFLICT DO NOTHING',
    ).run(userId, 'route', routeId, external ? 1 : 0, now());
  };
  grantRoute(byUsername.get('viewer'), routeTehranDubai);
  grantRoute(byUsername.get('viewer'), routeDubaiTehran);
  grantRoute(byUsername.get('operator'), routeTehranDubai);
  grantRoute(byUsername.get('operator'), routeDubaiTehran);
  grantRoute(byUsername.get('external'), routeTehranDubai, true);

  console.log('داده نمونه ایجاد شد.');
  console.log('کاربران نمونه:');
  console.log('  admin / Admin@12345 (ادمین)');
  console.log('  approver / Approver@12345 (مدیر تأییدکننده)');
  console.log('  operator / Operator@12345 (ثبت‌کننده نرخ)');
  console.log('  viewer / Viewer@12345 (مشاهده‌گر داخلی)');
  console.log('  external / External@12345 (مشاهده‌گر بیرونی)');
  console.log(`نرخ USD تهران: #${usdTehran} — مسیر دلار تهران ← دلار دبی: #${routeTehranDubai}`);
}

if (import.meta.main) {
  const reset = process.argv.includes('--reset');
  const path = process.env.DB_PATH ?? './data/khalij.sqlite';
  if (reset) {
    closeDb();
    try {
      const { rmSync } = await import('node:fs');
      rmSync(path, { force: true });
      rmSync(`${path}-wal`, { force: true });
      rmSync(`${path}-shm`, { force: true });
      console.log('پایگاه‌داده قبلی حذف شد.');
    } catch {
      /* ignore */
    }
  }
  openDb(path);
  migrate(db());
  await seedDatabase();
}
