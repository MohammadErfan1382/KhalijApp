import { get, post, page, redirect, requireUser, formString, formInt, formBool, type Ctx } from '../http';
import { db, now, setSetting, setting, type UserRow } from '../db';
import { PERMISSION_DEFS, can, permissionOrigins, permissionsOf, rolesOf, scopeDecision } from '../rbac';
import { audit, recentAudit } from '../audit';
import { hashPassword } from '../auth';
import { activateUser, disableUser } from './auth';
import { pilotMetrics } from '../metrics';
import { setExternalVisibility, WorkflowError } from '../workflow';
import { badge, csrfInput, esc, fmtDateTime, selectOptions } from '../ui';

function requireAdmin(ctx: Ctx) {
  const user = requireUser(ctx);
  if (!can(user, 'admin.manage')) throw new WorkflowError('forbidden', 'این بخش فقط برای ادمین است.');
  return user;
}

function requireUserManager(ctx: Ctx) {
  const user = requireUser(ctx);
  if (!can(user, 'user.manage')) throw new WorkflowError('forbidden', 'این بخش به مجوز مدیریت کاربران نیاز دارد.');
  return user;
}

function chk(ok: boolean, message: string): void {
  if (!ok) throw new WorkflowError('invalid', message);
}

function hub(ctx: Ctx) {
  const user = requireUser(ctx);
  const counts = {
    items: db().query<{ c: number }, []>('SELECT COUNT(*) AS c FROM item').get()!.c,
    markets: db().query<{ c: number }, []>('SELECT COUNT(*) AS c FROM market').get()!.c,
    users: db().query<{ c: number }, []>('SELECT COUNT(*) AS c FROM app_user').get()!.c,
    pendingUsers: db().query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM app_user WHERE status='pending'`).get()!.c,
    audit: db().query<{ c: number }, []>('SELECT COUNT(*) AS c FROM audit_event').get()!.c,
  };
  const link = (href: string, title: string) => `<div class="card"><h2><a href="${href}">${esc(title)}</a></h2></div>`;
  return page(
    ctx,
    'مدیریت سامانه',
    `<div class="stat-row">
      <div class="stat"><div class="label">اقلام</div><div class="value num">${counts.items}</div></div>
      <div class="stat"><div class="label">بازارها</div><div class="value num">${counts.markets}</div></div>
      <div class="stat"><div class="label">کاربران</div><div class="value num">${counts.users}</div></div>
      <div class="stat"><div class="label">در انتظار تأیید حساب</div><div class="value num">${counts.pendingUsers}</div></div>
    </div>
    <div class="grid-2">
      ${link('/admin/items', 'اقلام و واحدهای قیمت‌گذاری')}
      ${link('/admin/geo', 'کشور، منطقه و شهر')}
      ${link('/admin/markets', 'بازارها')}
      ${link('/admin/currencies', 'ارتباط ارز فیات و کشور')}
      ${can(user, 'user.manage') ? link('/admin/users', 'کاربران، نقش‌ها و مجوزها') : ''}
      ${link('/admin/roles', 'نقش‌ها و مجوزها')}
      ${link('/admin/visibility', 'نمایش بیرونی نرخ‌ها و مسیرها')}
      ${link('/admin/settings', 'تنظیمات')}
      ${link('/admin/metrics', 'سنجش زمان‌های پایلوت')}
      ${can(user, 'audit.view') ? link('/admin/audit', 'سابقه حسابرسی') : ''}
    </div>`,
  );
}

function itemsPage(ctx: Ctx) {
  requireAdmin(ctx);
  const items = db()
    .query<{ id: number; kind: string; code: string; name_fa: string; active: number; supports_buy_sell: number }, []>(
      'SELECT id, kind, code, name_fa, active, supports_buy_sell FROM item ORDER BY kind, id',
    )
    .all();
  const rows = items
    .map((i) => {
      const units = db()
        .query<{ id: number; code: string; name_fa: string; active: number }, [number]>(
          'SELECT id, code, name_fa, active FROM item_unit WHERE item_id = ? ORDER BY id',
        )
        .all(i.id);
      return `<tr>
        <td><b>${esc(i.name_fa)}</b><br><span class="muted small">${esc(i.code)}</span></td>
        <td>${esc(i.kind === 'gold' ? 'طلا' : i.kind === 'crypto' ? 'رمزارز' : i.kind === 'fiat' ? 'فیات' : 'واحد')}</td>
        <td>${units.map((u) => `${esc(u.name_fa)} ${u.active ? '' : badge('غیرفعال', 'muted')}`).join('<br>') || '—'}
          <form method="post" action="/admin/items/${i.id}/units" class="inline">
            ${csrfInput(ctx)}
            <input name="code" placeholder="کد" style="width:5rem;display:inline-block">
            <input name="name_fa" placeholder="نام واحد" style="width:7rem;display:inline-block">
            <button class="btn small ghost" type="submit">افزودن</button>
          </form>
        </td>
        <td>${i.active ? badge('فعال', 'ok') : badge('غیرفعال', 'muted')}<br>${i.supports_buy_sell ? badge('خرید/فروش', 'info') : badge('فقط خرید', 'muted')}</td>
        <td>
          <form method="post" action="/admin/items/${i.id}/toggle" class="inline">${csrfInput(ctx)}<button class="btn small ghost" type="submit">${i.active ? 'غیرفعال‌سازی' : 'فعال‌سازی'}</button></form>
          <form method="post" action="/admin/items/${i.id}/buy-sell" class="inline">${csrfInput(ctx)}<input type="hidden" name="value" value="${i.supports_buy_sell ? '0' : '1'}"><button class="btn small ghost" type="submit">${i.supports_buy_sell ? 'فقط خرید' : 'خرید و فروش'}</button></form>
        </td>
      </tr>`;
    })
    .join('');
  return page(
    ctx,
    'اقلام و واحدهای قیمت‌گذاری',
    `<div class="card">
      <h2>افزودن قلم</h2>
      <form method="post" action="/admin/items">
        ${csrfInput(ctx)}
        <div class="inline-fields">
          <div><label>نوع</label><select name="kind">
            <option value="fiat">ارز فیات</option><option value="crypto">رمزارز</option>
            <option value="gold">طلا</option><option value="unit">واحد</option></select></div>
          <div><label>کد</label><input name="code" required placeholder="USD"></div>
        </div>
        <label>نام فارسی</label><input name="name_fa" required placeholder="دلار آمریکا">
        <label><input type="checkbox" name="supports_buy_sell" value="1" checked style="width:auto"> خرید و فروش هر دو فعال باشد (O-01)</label>
        <button class="btn" type="submit">افزودن قلم</button>
      </form>
    </div>
    <div class="card"><div class="table-wrap"><table>
      <thead><tr><th>قلم</th><th>نوع</th><th>واحد قیمت‌گذاری</th><th>وضعیت</th><th>تغییر</th></tr></thead>
      <tbody>${rows}</tbody></table></div></div>`,
    true,
  );
}

function geoPage(ctx: Ctx) {
  requireAdmin(ctx);
  const countries = db().query<{ id: number; code: string; name_fa: string; active: number }, []>('SELECT * FROM country ORDER BY id').all();
  const regions = db().query<{ id: number; name_fa: string; country: string; active: number }, []>(
    'SELECT r.id, r.name_fa, c.name_fa AS country, r.active FROM region r JOIN country c ON c.id = r.country_id ORDER BY r.id',
  ).all();
  const cities = db().query<{ id: number; name_fa: string; country: string; region: string | null; active: number }, []>(
    `SELECT ci.id, ci.name_fa, c.name_fa AS country, r.name_fa AS region, ci.active FROM city ci
     JOIN country c ON c.id = ci.country_id LEFT JOIN region r ON r.id = ci.region_id ORDER BY ci.id`,
  ).all();
  const countryOpts = selectOptions(countries.map((c) => ({ id: c.id, label: c.name_fa })), null, 'کشور…');
  const regionOpts = selectOptions(regions.map((r) => ({ id: r.id, label: `${r.country} — ${r.name_fa}` })), null, 'منطقه (اختیاری)');
  return page(
    ctx,
    'جغرافیا',
    `<div class="grid-2">
      <div class="card"><h2>کشور</h2>
        <form method="post" action="/admin/geo/country">${csrfInput(ctx)}
          <label>کد</label><input name="code" required><label>نام</label><input name="name_fa" required>
          <button class="btn" type="submit">افزودن کشور</button></form>
        <table><tbody>${countries.map((c) => `<tr><td>${esc(c.name_fa)}</td><td class="muted small">${esc(c.code)}</td><td><form method="post" action="/admin/geo/country/${c.id}/toggle" class="inline">${csrfInput(ctx)}<button class="btn small ghost">${c.active ? 'غیرفعال' : 'فعال'}</button></form></td></tr>`).join('')}</tbody></table>
      </div>
      <div class="card"><h2>منطقه (زیر کشور)</h2>
        <form method="post" action="/admin/geo/region">${csrfInput(ctx)}
          <label>کشور</label><select name="country_id" required>${countryOpts}</select>
          <label>کد</label><input name="code" required><label>نام</label><input name="name_fa" required>
          <button class="btn" type="submit">افزودن منطقه</button></form>
        <table><tbody>${regions.map((r) => `<tr><td>${esc(r.country)} — ${esc(r.name_fa)}</td><td><form method="post" action="/admin/geo/region/${r.id}/toggle" class="inline">${csrfInput(ctx)}<button class="btn small ghost">${r.active ? 'غیرفعال' : 'فعال'}</button></form></td></tr>`).join('')}</tbody></table>
      </div>
      <div class="card"><h2>شهر</h2>
        <form method="post" action="/admin/geo/city">${csrfInput(ctx)}
          <label>کشور</label><select name="country_id" required>${countryOpts}</select>
          <label>منطقه (اختیاری؛ شهر می‌تواند مستقیم زیر کشور باشد)</label><select name="region_id">${regionOpts}</select>
          <label>کد</label><input name="code" required><label>نام</label><input name="name_fa" required>
          <button class="btn" type="submit">افزودن شهر</button></form>
        <table><tbody>${cities.map((c) => `<tr><td>${esc(c.name_fa)} <span class="muted small">(${esc(c.country)}${c.region ? ' / ' + esc(c.region) : ''})</span></td><td><form method="post" action="/admin/geo/city/${c.id}/toggle" class="inline">${csrfInput(ctx)}<button class="btn small ghost">${c.active ? 'غیرفعال' : 'فعال'}</button></form></td></tr>`).join('')}</tbody></table>
      </div>
    </div>`,
    true,
  );
}

function marketsPage(ctx: Ctx) {
  requireAdmin(ctx);
  const markets = db().query<{ id: number; code: string; name_fa: string; geo_level: string; country: string | null; region: string | null; city: string | null; active: number; external_visible: number; quote: string | null }, []>(
    `SELECT m.*, c.name_fa AS country, r.name_fa AS region, ci.name_fa AS city, q.name_fa AS quote
     FROM market m JOIN country c ON c.id = m.country_id LEFT JOIN region r ON r.id = m.region_id
     LEFT JOIN city ci ON ci.id = m.city_id LEFT JOIN item q ON q.id = m.default_quote_item_id ORDER BY m.id`,
  ).all();
  const countries = db().query<{ id: number; label: string }, []>('SELECT id, name_fa AS label FROM country WHERE active=1 ORDER BY id').all();
  const regions = db().query<{ id: number; label: string }, []>(`SELECT r.id, c.name_fa || ' — ' || r.name_fa AS label FROM region r JOIN country c ON c.id=r.country_id WHERE r.active=1 ORDER BY r.id`).all();
  const cities = db().query<{ id: number; label: string }, []>(`SELECT ci.id, c.name_fa || ' — ' || ci.name_fa AS label FROM city ci JOIN country c ON c.id=ci.country_id WHERE ci.active=1 ORDER BY ci.id`).all();
  const quotes = db().query<{ id: number; label: string }, []>(`SELECT id, name_fa AS label FROM item WHERE kind='fiat' AND active=1 ORDER BY id`).all();
  const rows = markets
    .map(
      (m) => `<tr>
        <td><b>${esc(m.name_fa)}</b><br><span class="muted small">${esc(m.code)}</span></td>
        <td>${esc(m.geo_level === 'country' ? 'کشور' : m.geo_level === 'region' ? 'منطقه' : 'شهر')}: ${esc(
          m.city ?? m.region ?? m.country ?? '—',
        )}${m.region && m.city ? ' / ' + esc(m.region) : ''}</td>
        <td>${esc(m.quote ?? '—')}</td>
        <td>${m.active ? badge('فعال', 'ok') : badge('غیرفعال', 'muted')}</td>
        <td>${m.external_visible ? badge('بیرونی', 'info') : badge('داخلی', 'muted')}</td>
        <td>
          <form method="post" action="/admin/markets/${m.id}/toggle" class="inline">${csrfInput(ctx)}<button class="btn small ghost">${m.active ? 'غیرفعال' : 'فعال'}</button></form>
          <form method="post" action="/admin/markets/${m.id}/external" class="inline">${csrfInput(ctx)}<input type="hidden" name="value" value="${m.external_visible ? '0' : '1'}"><button class="btn small ghost">${m.external_visible ? 'بستن بیرون' : 'فعال برای بیرون'}</button></form>
        </td>
      </tr>`,
    )
    .join('');
  return page(
    ctx,
    'بازارها',
    `<div class="card"><h2>افزودن بازار</h2>
      <form method="post" action="/admin/markets">${csrfInput(ctx)}
        <div class="inline-fields">
          <div><label>کد</label><input name="code" required></div>
          <div><label>نام فارسی</label><input name="name_fa" required></div>
        </div>
        <label>سطح جغرافیایی</label>
        <select name="geo_level"><option value="city">شهر</option><option value="region">منطقه</option><option value="country">کشور</option></select>
        <label>کشور</label><select name="country_id" required>${selectOptions(countries, null, 'کشور…')}</select>
        <label>منطقه (برای سطح منطقه)</label><select name="region_id">${selectOptions(regions, null, 'بدون منطقه')}</select>
        <label>شهر (برای سطح شهر)</label><select name="city_id">${selectOptions(cities, null, 'بدون شهر')}</select>
        <label>ارز مظنه پیش‌فرض</label><select name="default_quote_item_id">${selectOptions(quotes, null, 'بدون پیش‌فرض')}</select>
        <button class="btn" type="submit">افزودن بازار</button>
      </form></div>
      <div class="card"><div class="table-wrap"><table>
        <thead><tr><th>بازار</th><th>دامنه جغرافیایی</th><th>ارز مظنه</th><th>وضعیت</th><th>نمایش بیرونی</th><th>تغییر</th></tr></thead>
        <tbody>${rows}</tbody></table></div></div>`,
    true,
  );
}

function currenciesPage(ctx: Ctx) {
  requireAdmin(ctx);
  const fiats = db().query<{ id: number; code: string; name_fa: string }, []>(`SELECT id, code, name_fa FROM item WHERE kind='fiat' ORDER BY id`).all();
  const countries = db().query<{ id: number; name_fa: string }, []>('SELECT id, name_fa FROM country ORDER BY id').all();
  const links = new Set(
    db().query<{ item_id: number; country_id: number }, []>('SELECT item_id, country_id FROM fiat_item_country').all().map((l) => `${l.item_id}:${l.country_id}`),
  );
  const rows = fiats
    .map(
      (f) => `<tr><td><b>${esc(f.name_fa)}</b> <span class="muted small">${esc(f.code)}</span></td>
        <td>${countries
          .map((c) => {
            const on = links.has(`${f.id}:${c.id}`);
            return `<form method="post" action="/admin/currencies/link" class="inline">${csrfInput(ctx)}
              <input type="hidden" name="item_id" value="${f.id}"><input type="hidden" name="country_id" value="${c.id}">
              <input type="hidden" name="action" value="${on ? 'unlink' : 'link'}">
              <button class="btn small ${on ? '' : 'ghost'}">${esc(c.name_fa)}${on ? ' ✓' : ''}</button></form> `;
          })
          .join('')}</td></tr>`,
    )
    .join('');
  return page(
    ctx,
    'ارتباط ارز فیات و کشور',
    `<div class="card"><p class="hint">این ارتباط چندبه‌چند و مستقل از بازار است؛ روی نرخ‌های بازار اثری نمی‌گذارد.</p>
      <div class="table-wrap"><table><thead><tr><th>ارز</th><th>کشورها (کلیک = تغییر)</th></tr></thead><tbody>${rows}</tbody></table></div></div>`,
    true,
  );
}

export function registerAdminRoutes(): void {
  get('/admin', hub);

  get('/admin/items', itemsPage);
  post('/admin/items', (ctx) => {
    requireAdmin(ctx);
    const kind = formString(ctx, 'kind');
    chk(['fiat', 'crypto', 'gold', 'unit'].includes(kind), 'نوع قلم نامعتبر است.');
    const code = formString(ctx, 'code').toUpperCase();
    const name = formString(ctx, 'name_fa');
    chk(code.length >= 2 && name.length >= 2, 'کد و نام قلم الزامی است.');
    try {
      db().run('INSERT INTO item (kind, code, name_fa, active, supports_buy_sell, created_at) VALUES (?, ?, ?, 1, ?, ?)', [
        kind,
        code,
        name,
        formBool(ctx, 'supports_buy_sell') ? 1 : 0,
        now(),
      ]);
    } catch {
      return redirect('/admin/items', { error: 'کد قلم تکراری است.' });
    }
    audit({ actorId: ctx.user!.id, action: 'item.created', details: { code, kind }, ip: ctx.ip });
    return redirect('/admin/items', { notice: 'قلم اضافه شد. برای ثبت نرخ، واحد قیمت‌گذاری تعریف کنید.' });
  });
  post('/admin/items/:id/toggle', (ctx) => {
    requireAdmin(ctx);
    const id = Number(ctx.params.id);
    db().run('UPDATE item SET active = 1 - active WHERE id = ?', [id]);
    audit({ actorId: ctx.user!.id, action: 'item.toggled', entityKind: 'item', entityId: id, ip: ctx.ip });
    return redirect('/admin/items', { notice: 'وضعیت قلم تغییر کرد.' });
  });
  post('/admin/items/:id/buy-sell', (ctx) => {
    requireAdmin(ctx);
    const id = Number(ctx.params.id);
    const value = formString(ctx, 'value') === '1' ? 1 : 0;
    db().run('UPDATE item SET supports_buy_sell = ? WHERE id = ?', [value, id]);
    audit({ actorId: ctx.user!.id, action: 'item.buy_sell_changed', entityKind: 'item', entityId: id, details: { value }, ip: ctx.ip });
    return redirect('/admin/items', { notice: 'سیاست خرید/فروش قلم به‌روز شد.' });
  });
  post('/admin/items/:id/units', (ctx) => {
    requireAdmin(ctx);
    const id = Number(ctx.params.id);
    const code = formString(ctx, 'code');
    const name = formString(ctx, 'name_fa');
    chk(Boolean(code && name), 'کد و نام واحد الزامی است.');
    try {
      db().run('INSERT INTO item_unit (item_id, code, name_fa) VALUES (?, ?, ?)', [id, code, name]);
    } catch {
      return redirect('/admin/items', { error: 'این واحد قبلاً ثبت شده است.' });
    }
    audit({ actorId: ctx.user!.id, action: 'item_unit.created', entityKind: 'item', entityId: id, details: { code }, ip: ctx.ip });
    return redirect('/admin/items', { notice: 'واحد قیمت‌گذاری اضافه شد.' });
  });
  post('/admin/units/:id/toggle', (ctx) => {
    requireAdmin(ctx);
    db().run('UPDATE item_unit SET active = 1 - active WHERE id = ?', [Number(ctx.params.id)]);
    return redirect('/admin/items', { notice: 'وضعیت واحد تغییر کرد.' });
  });

  get('/admin/geo', geoPage);
  post('/admin/geo/country', (ctx) => {
    requireAdmin(ctx);
    db().run('INSERT INTO country (code, name_fa) VALUES (?, ?)', [formString(ctx, 'code').toUpperCase(), formString(ctx, 'name_fa')]);
    audit({ actorId: ctx.user!.id, action: 'country.created', ip: ctx.ip });
    return redirect('/admin/geo', { notice: 'کشور اضافه شد.' });
  });
  post('/admin/geo/region', (ctx) => {
    requireAdmin(ctx);
    const countryId = formInt(ctx, 'country_id');
    chk(Boolean(countryId), 'کشور الزامی است.');
    db().run('INSERT INTO region (country_id, code, name_fa) VALUES (?, ?, ?)', [countryId, formString(ctx, 'code').toUpperCase(), formString(ctx, 'name_fa')]);
    return redirect('/admin/geo', { notice: 'منطقه اضافه شد.' });
  });
  post('/admin/geo/city', (ctx) => {
    requireAdmin(ctx);
    const countryId = formInt(ctx, 'country_id');
    chk(Boolean(countryId), 'کشور الزامی است.');
    db().run('INSERT INTO city (country_id, region_id, code, name_fa) VALUES (?, ?, ?, ?)', [
      countryId,
      formInt(ctx, 'region_id'),
      formString(ctx, 'code').toUpperCase(),
      formString(ctx, 'name_fa'),
    ]);
    return redirect('/admin/geo', { notice: 'شهر اضافه شد.' });
  });
  for (const type of ['country', 'region', 'city'] as const) {
    post(`/admin/geo/${type}/:id/toggle`, (ctx) => {
      requireAdmin(ctx);
      db().run(`UPDATE ${type} SET active = 1 - active WHERE id = ?`, [Number(ctx.params.id)]);
      return redirect('/admin/geo', { notice: 'وضعیت تغییر کرد.' });
    });
  }

  get('/admin/markets', marketsPage);
  post('/admin/markets', (ctx) => {
    requireAdmin(ctx);
    const geoLevel = formString(ctx, 'geo_level');
    const countryId = formInt(ctx, 'country_id');
    chk(Boolean(countryId), 'کشور الزامی است.');
    const regionId = formInt(ctx, 'region_id');
    const cityId = formInt(ctx, 'city_id');
    try {
      db().run(
        `INSERT INTO market (code, name_fa, geo_level, country_id, region_id, city_id, default_quote_item_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          formString(ctx, 'code').toUpperCase(),
          formString(ctx, 'name_fa'),
          geoLevel,
          countryId,
          geoLevel === 'region' ? regionId : cityId ? regionId : null,
          geoLevel === 'city' ? cityId : null,
          formInt(ctx, 'default_quote_item_id'),
          now(),
        ],
      );
    } catch {
      return redirect('/admin/markets', { error: 'بازار ثبت نشد؛ سطح جغرافیایی و شناسه‌ها را بررسی کنید.' });
    }
    return redirect('/admin/markets', { notice: 'بازار اضافه شد.' });
  });
  post('/admin/markets/:id/toggle', (ctx) => {
    requireAdmin(ctx);
    db().run('UPDATE market SET active = 1 - active WHERE id = ?', [Number(ctx.params.id)]);
    return redirect('/admin/markets', { notice: 'وضعیت بازار تغییر کرد.' });
  });
  post('/admin/markets/:id/external', (ctx) => {
    const user = requireAdmin(ctx);
    db().run('UPDATE market SET external_visible = ? WHERE id = ?', [formString(ctx, 'value') === '1' ? 1 : 0, Number(ctx.params.id)]);
    audit({ actorId: user.id, action: 'market.external_changed', entityKind: 'market', entityId: Number(ctx.params.id), ip: ctx.ip });
    return redirect('/admin/markets', { notice: 'وضعیت نمایش بیرونی بازار تغییر کرد.' });
  });

  get('/admin/currencies', currenciesPage);
  post('/admin/currencies/link', (ctx) => {
    requireAdmin(ctx);
    const itemId = formInt(ctx, 'item_id');
    const countryId = formInt(ctx, 'country_id');
    chk(Boolean(itemId && countryId), 'ارز و کشور الزامی است.');
    if (formString(ctx, 'action') === 'unlink') {
      db().run('DELETE FROM fiat_item_country WHERE item_id = ? AND country_id = ?', [itemId, countryId]);
    } else {
      db().query('INSERT INTO fiat_item_country (item_id, country_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(itemId, countryId);
    }
    audit({ actorId: ctx.user!.id, action: 'fiat_country.changed', details: { itemId, countryId, action: formString(ctx, 'action') }, ip: ctx.ip });
    return redirect('/admin/currencies', { notice: 'ارتباط ارز و کشور به‌روز شد.' });
  });

  registerUserRoutes();
  registerRoleRoutes();
  registerVisibilityRoutes();
  registerSettingsRoutes();
}

function usersPage(ctx: Ctx) {
  requireUserManager(ctx);
  const users = db()
    .query<{ id: number; full_name: string; username: string | null; mobile: string | null; status: string; is_active: number; created_at: string }, []>(
      'SELECT id, full_name, username, mobile, status, is_active, created_at FROM app_user ORDER BY id',
    )
    .all();
  const roles = db().query<{ id: number; code: string; name_fa: string }, []>('SELECT id, code, name_fa FROM role ORDER BY id').all();
  const markets = db().query<{ id: number; label: string }, []>(`SELECT id, name_fa AS label FROM market WHERE active=1 ORDER BY id`).all();
  const rows = users
    .map((u) => {
      const rs = db()
        .query<{ name_fa: string }, [number]>('SELECT r.name_fa FROM role r JOIN user_role ur ON ur.role_id=r.id WHERE ur.user_id=? ORDER BY r.id')
        .all(u.id);
      return `<tr>
        <td><a href="/admin/users/${u.id}"><b>${esc(u.full_name)}</b></a><br><span class="muted small">${esc(u.username ?? '—')} ${esc(u.mobile ?? '')}</span></td>
        <td>${rs.map((r) => badge(r.name_fa, 'info')).join(' ') || badge('بدون نقش', 'danger')}</td>
        <td>${u.status === 'active' ? badge('فعال', 'ok') : u.status === 'pending' ? badge('در انتظار تأیید', 'warn') : badge('غیرفعال', 'danger')}</td>
        <td>
          ${u.status !== 'active' ? `<form method="post" action="/admin/users/${u.id}/status" class="inline">${csrfInput(ctx)}<input type="hidden" name="action" value="activate"><button class="btn small">فعال‌سازی</button></form>` : ''}
          ${u.status === 'active' ? `<form method="post" action="/admin/users/${u.id}/status" class="inline">${csrfInput(ctx)}<input type="hidden" name="action" value="disable"><input name="reason" placeholder="دلیل" style="width:6rem;display:inline-block"><button class="btn small danger">غیرفعال‌سازی</button></form>` : ''}
        </td>
      </tr>`;
    })
    .join('');
  const invitations = db()
    .query<{ id: number; mobile: string | null; email: string | null; role_code: string | null; status: string; created_at: string }, []>(
      'SELECT id, mobile, email, role_code, status, created_at FROM invitation ORDER BY id DESC LIMIT 20',
    )
    .all();
  return page(
    ctx,
    'کاربران',
    `<div class="card"><h2>کاربر جدید</h2>
      <form method="post" action="/admin/users">${csrfInput(ctx)}
        <div class="inline-fields">
          <div><label>نام نمایشی</label><input name="full_name" required></div>
          <div><label>نام کاربری</label><input name="username" required></div>
          <div><label>رمز عبور</label><input name="password" type="password" required></div>
          <div><label>موبایل</label><input name="mobile" placeholder="+98912..."></div>
          <div><label>ایمیل (گوگل)</label><input name="email" type="email"></div>
          <div><label>نقش</label><select name="role_code">${selectOptions(roles.map((r) => ({ id: r.code, label: r.name_fa })), null, 'بدون نقش')}</select></div>
        </div>
        <label>بازارهای مجاز (چند انتخاب)</label>
        <select name="market_ids" multiple size="4">${markets.map((m) => `<option value="${m.id}">${esc(m.label)}</option>`).join('')}</select>
        <button class="btn" type="submit">ایجاد کاربر</button>
      </form></div>
      <div class="card"><h2>کاربران</h2><div class="table-wrap"><table>
        <thead><tr><th>کاربر</th><th>نقش‌ها</th><th>وضعیت</th><th>عملیات</th></tr></thead><tbody>${rows}</tbody></table></div></div>
      <div class="card"><h2>دعوت‌نامه‌ها</h2>
        <form method="post" action="/admin/invitations" class="inline">${csrfInput(ctx)}
          <input name="mobile" placeholder="موبایل" style="width:10rem;display:inline-block">
          <input name="email" placeholder="ایمیل" style="width:12rem;display:inline-block">
          <select name="role_code" style="width:12rem;display:inline-block">${selectOptions(roles.map((r) => ({ id: r.code, label: r.name_fa })), '', 'نقش')}</select>
          <button class="btn small" type="submit">ثبت دعوت</button></form>
        <table><tbody>${invitations.map((i) => `<tr><td class="small">${esc(i.mobile ?? i.email ?? '—')}</td><td class="small">${esc(i.role_code ?? '—')}</td><td>${i.status === 'open' ? badge('باز', 'warn') : badge(i.status === 'accepted' ? 'پذیرفته' : 'لغو', 'muted')}</td><td class="small">${esc(fmtDateTime(i.created_at))}</td></tr>`).join('') || '<tr><td class="muted">دعوتی ثبت نشده.</td></tr>'}</tbody></table>
      </div>`,
    true,
  );
}

function userDetailPage(ctx: Ctx) {
  requireUserManager(ctx);
  const id = Number(ctx.params.id);
  const u = db().query<UserRow, [number]>('SELECT * FROM app_user WHERE id = ?').get(id);
  if (!u) return redirect('/admin/users', { error: 'کاربر پیدا نشد.' });
  const roles = db().query<{ id: number; code: string; name_fa: string }, []>('SELECT id, code, name_fa FROM role ORDER BY id').all();
  const myRoles = rolesOf(id);
  const origins = permissionOrigins(id);
  const overrides = db().query<{ permission_code: string; effect: string; reason: string | null }, [number]>('SELECT permission_code, effect, reason FROM user_permission WHERE user_id = ?').all(id);
  const scopes = db().query<{ scope_type: string; scope_id: number; can_view: number; is_external: number }, [number]>('SELECT scope_type, scope_id, can_view, is_external FROM user_scope WHERE user_id = ?').all(id);
  const markets = db().query<{ id: number; label: string }, []>('SELECT id, name_fa AS label FROM market ORDER BY id').all();
  const routes = db().query<{ id: number; label: string }, []>(`SELECT tr.id, si.name_fa || ' ' || sm.name_fa || ' ← ' || di.name_fa || ' ' || dm.name_fa AS label FROM transfer_route tr JOIN item si ON si.id=tr.source_item_id JOIN market sm ON sm.id=tr.source_market_id JOIN item di ON di.id=tr.dest_item_id JOIN market dm ON dm.id=tr.dest_market_id ORDER BY tr.id`).all();
  const perms = permissionsOf(id);

  const scopeRows = scopes
    .map((s) => {
      const label = s.scope_type === 'market' ? markets.find((m) => m.id === s.scope_id)?.label : routes.find((r) => r.id === s.scope_id)?.label;
      return `<tr><td>${esc(s.scope_type === 'market' ? 'بازار' : 'مسیر')}</td><td>${esc(label ?? s.scope_id)}</td>
        <td>${s.can_view ? badge('مجاز', 'ok') : badge('محدودیت صریح', 'danger')}</td>
        <td>${s.is_external ? badge('بیرونی', 'info') : '—'}</td>
        <td><form method="post" action="/admin/users/${id}/scopes" class="inline">${csrfInput(ctx)}
          <input type="hidden" name="scope_type" value="${esc(s.scope_type)}"><input type="hidden" name="scope_id" value="${s.scope_id}">
          <input type="hidden" name="remove" value="1"><button class="btn small ghost">حذف</button></form></td></tr>`;
    })
    .join('');

  const accessTable = markets
    .map((m) => {
      const d = scopeDecision(u, 'market', m.id, false);
      const dex = scopeDecision(u, 'market', m.id, true);
      return `<tr><td>${esc(m.label)}</td><td>${d.allowed ? badge('مجاز', 'ok') : badge('ندارد', 'muted')}</td><td class="small">${esc(d.origin)}</td>
        <td>${dex.allowed ? badge('مجاز', 'ok') : badge('ندارد', 'muted')}</td><td class="small">${esc(dex.origin)}</td></tr>`;
    })
    .join('');

  return page(
    ctx,
    `کاربر: ${u.full_name}`,
    `<div class="card">
      <p>نام کاربری: ${esc(u.username ?? '—')} | موبایل: ${esc(u.mobile ?? '—')} | ایمیل: ${esc(u.email ?? '—')}</p>
      <p>وضعیت: ${u.status === 'active' ? badge('فعال', 'ok') : u.status === 'pending' ? badge('در انتظار تأیید', 'warn') : badge('غیرفعال', 'danger')}
        ${u.disabled_reason ? `<span class="small muted">دلیل: ${esc(u.disabled_reason)}</span>` : ''}</p>
      <div class="actions">
        ${u.status !== 'active' ? `<form method="post" action="/admin/users/${id}/status" class="inline">${csrfInput(ctx)}<input type="hidden" name="action" value="activate"><button class="btn">فعال‌سازی حساب</button></form>` : ''}
        ${u.status === 'active' ? `<form method="post" action="/admin/users/${id}/status" class="inline">${csrfInput(ctx)}<input type="hidden" name="action" value="disable"><input name="reason" placeholder="دلیل غیرفعال‌سازی" required style="width:14rem;display:inline-block"><button class="btn danger">غیرفعال‌سازی</button></form>` : ''}
      </div>
      <form method="post" action="/admin/users/${id}/password" class="inline">${csrfInput(ctx)}
        <input name="password" type="password" placeholder="رمز جدید" required style="width:12rem;display:inline-block">
        <button class="btn ghost small">تغییر رمز</button></form>
    </div>
    <div class="grid-2">
      <div class="card"><h2>نقش‌ها</h2>
        <p>${myRoles.map((r) => badge(r.name_fa, 'info')).join(' ') || '—'}</p>
        <form method="post" action="/admin/users/${id}/roles">${csrfInput(ctx)}
          <select name="role_id">${selectOptions(roles.map((r) => ({ id: r.id, label: r.name_fa })), '', 'نقش…')}</select>
          <button class="btn small" name="action" value="add" type="submit">افزودن نقش</button>
          <button class="btn small ghost" name="action" value="remove" type="submit">حذف نقش</button>
        </form>
        <h2>مجوز و محدودیت فردی</h2>
        <p class="small muted">محدودیت فردی (deny) بر مجوز ارث‌رسیده اولویت دارد (A-03).</p>
        <form method="post" action="/admin/users/${id}/permissions">${csrfInput(ctx)}
          <select name="permission_code">${PERMISSION_DEFS.map((p) => `<option value="${p.code}">${esc(p.name_fa)}</option>`).join('')}</select>
          <input name="reason" placeholder="دلیل (اختیاری)">
          <select name="effect"><option value="deny">محدودیت (deny)</option><option value="allow">مجوز (allow)</option><option value="clear">حذف استثنا</option></select>
          <button class="btn small" type="submit">اعمال</button>
        </form>
        <table><tbody>${overrides.map((o) => `<tr><td class="small">${esc(o.permission_code)}</td><td>${o.effect === 'deny' ? badge('deny', 'danger') : badge('allow', 'ok')}</td><td class="small">${esc(o.reason ?? '—')}</td></tr>`).join('') || '<tr><td class="muted small">استثنای فردی نیست.</td></tr>'}</tbody></table>
      </div>
      <div class="card"><h2>دامنه دسترسی</h2>
        <form method="post" action="/admin/users/${id}/scopes">${csrfInput(ctx)}
          <label>نوع دامنه</label>
          <select name="scope_type"><option value="market">بازار (نرخ نقدی)</option><option value="route">مسیر (حواله)</option></select>
          <label>بازار / مسیر</label>
          <select name="scope_id">${markets.map((m) => `<option value="market:${m.id}">بازار: ${esc(m.label)}</option>`).join('')}${routes.map((r) => `<option value="route:${r.id}">مسیر: ${esc(r.label)}</option>`).join('')}</select>
          <label>نوع مجوز</label>
          <select name="can_view"><option value="1">مجاز</option><option value="0">محدودیت صریح</option></select>
          <label><input type="checkbox" name="is_external" value="1" style="width:auto"> برای مشاهده بیرونی مجاز باشد</label>
          <button class="btn small" type="submit">ذخیره دامنه</button>
        </form>
        <div class="table-wrap"><table><thead><tr><th>نوع</th><th>مورد</th><th>دسترسی</th><th>بیرونی</th><th></th></tr></thead><tbody>${scopeRows || '<tr><td colspan="5" class="muted small">دامنه‌ای تعریف نشده (دسترسی پیش‌فرض بسته).</td></tr>'}</tbody></table></div>
      </div>
    </div>
    <div class="card"><h2>بررسی دسترسی نهایی و منشأ آن</h2>
      <p class="small">مجوزهای مؤثر: ${Array.from(perms).map((p) => `<code>${esc(p)}</code>`).join(' ') || '—'}</p>
      <p class="small muted">${origins.map((o) => `${esc(o.code)} ← ${esc(o.source)} (${o.effect})`).join(' | ') || '—'}</p>
      <div class="table-wrap"><table><thead><tr><th>بازار</th><th>داخلی</th><th>منشأ</th><th>بیرونی</th><th>منشأ</th></tr></thead><tbody>${accessTable}</tbody></table></div>
    </div>`,
    true,
  );
}

function registerUserRoutes(): void {
  get('/admin/users', usersPage);
  get('/admin/users/:id', userDetailPage);

  post('/admin/users', async (ctx) => {
    requireUserManager(ctx);
    const username = formString(ctx, 'username');
    const password = formString(ctx, 'password');
    const fullName = formString(ctx, 'full_name');
    chk(username.length >= 3 && password.length >= 8 && fullName.length >= 2, 'نام کاربری (حداقل ۳) و رمز (حداقل ۸ نویسه) لازم است.');
    const hash = await hashPassword(password);
    let userId: number;
    try {
      const res = db().run(
        `INSERT INTO app_user (username, full_name, password_hash, mobile, email, status, is_active, created_at)
         VALUES (?, ?, ?, ?, ?, 'active', 1, ?)`,
        [username, fullName, hash, formString(ctx, 'mobile') || null, formString(ctx, 'email') || null, now()],
      );
      userId = Number(res.lastInsertRowid);
    } catch {
      return redirect('/admin/users', { error: 'نام کاربری، موبایل یا ایمیل تکراری است.' });
    }
    db().query(`INSERT INTO user_identity (user_id, provider, subject, created_at) VALUES (?, 'password', ?, ?)`).run(userId, username, now());
    const roleCode = formString(ctx, 'role_code');
    if (roleCode) {
      const role = db().query<{ id: number }, [string]>('SELECT id FROM role WHERE code = ?').get(roleCode);
      if (role) db().query('INSERT INTO user_role (user_id, role_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(userId, role.id);
    }
    for (const raw of ctx.form.getAll('market_ids')) {
      const mid = Number(raw);
      if (Number.isSafeInteger(mid)) {
        db().query('INSERT INTO user_scope (user_id, scope_type, scope_id, can_view, is_external, granted_by, granted_at) VALUES (?, ?, ?, 1, 0, ?, ?) ON CONFLICT DO NOTHING').run(userId, 'market', mid, ctx.user!.id, now());
      }
    }
    audit({ actorId: ctx.user!.id, action: 'user.created', entityKind: 'user', entityId: userId, details: { username, roleCode }, ip: ctx.ip });
    return redirect(`/admin/users/${userId}`, { notice: 'کاربر ایجاد شد.' });
  });

  post('/admin/users/:id/roles', (ctx) => {
    const actor = requireUserManager(ctx);
    const id = Number(ctx.params.id);
    const roleId = formInt(ctx, 'role_id');
    chk(Boolean(roleId), 'نقش را انتخاب کنید.');
    if (formString(ctx, 'action') === 'remove') {
      db().run('DELETE FROM user_role WHERE user_id = ? AND role_id = ?', [id, roleId]);
      audit({ actorId: actor.id, action: 'permission.role_removed', entityKind: 'user', entityId: id, details: { roleId }, ip: ctx.ip });
      return redirect(`/admin/users/${id}`, { notice: 'نقش حذف شد.' });
    }
    db().query('INSERT INTO user_role (user_id, role_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(id, roleId);
    audit({ actorId: actor.id, action: 'permission.role_added', entityKind: 'user', entityId: id, details: { roleId }, ip: ctx.ip });
    return redirect(`/admin/users/${id}`, { notice: 'نقش اضافه شد.' });
  });

  post('/admin/users/:id/permissions', (ctx) => {
    const actor = requireUserManager(ctx);
    const id = Number(ctx.params.id);
    const code = formString(ctx, 'permission_code');
    const effect = formString(ctx, 'effect');
    chk(Boolean(code), 'مجوز را انتخاب کنید.');
    if (effect === 'clear') {
      db().run('DELETE FROM user_permission WHERE user_id = ? AND permission_code = ?', [id, code]);
    } else {
      chk(effect === 'allow' || effect === 'deny', 'نوع اثر نامعتبر است.');
      db().query(
        `INSERT INTO user_permission (user_id, permission_code, effect, reason, granted_by, granted_at)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, permission_code) DO UPDATE SET effect=excluded.effect, reason=excluded.reason, granted_by=excluded.granted_by, granted_at=excluded.granted_at`,
      ).run(id, code, effect, formString(ctx, 'reason') || null, actor.id, now());
    }
    audit({ actorId: actor.id, action: 'permission.override_changed', entityKind: 'user', entityId: id, details: { code, effect }, reason: formString(ctx, 'reason'), ip: ctx.ip });
    return redirect(`/admin/users/${id}`, { notice: 'استثنای مجوز اعمال شد.' });
  });

  post('/admin/users/:id/scopes', (ctx) => {
    const actor = requireUserManager(ctx);
    const id = Number(ctx.params.id);
    const scopeType = formString(ctx, 'scope_type');
    const raw = formString(ctx, 'scope_id');
    const [typeFromValue, idFromValue] = raw.includes(':') ? raw.split(':') : [scopeType, raw];
    const type = (typeFromValue === 'route' ? 'route' : 'market') as 'market' | 'route';
    const scopeId = Number(idFromValue);
    chk(Number.isSafeInteger(scopeId) && scopeId > 0, 'دامنه را انتخاب کنید.');
    if (formString(ctx, 'remove') === '1') {
      db().run('DELETE FROM user_scope WHERE user_id = ? AND scope_type = ? AND scope_id = ?', [id, type, scopeId]);
    } else {
      const canView = formString(ctx, 'can_view') === '0' ? 0 : 1;
      const external = formBool(ctx, 'is_external') ? 1 : 0;
      db().query(
        `INSERT INTO user_scope (user_id, scope_type, scope_id, can_view, is_external, granted_by, granted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, scope_type, scope_id) DO UPDATE SET can_view=excluded.can_view, is_external=excluded.is_external, granted_by=excluded.granted_by, granted_at=excluded.granted_at`,
      ).run(id, type, scopeId, canView, external, actor.id, now());
    }
    audit({ actorId: actor.id, action: 'permission.scope_changed', entityKind: 'user', entityId: id, details: { type, scopeId, canView: formString(ctx, 'can_view'), external: formBool(ctx, 'is_external') }, ip: ctx.ip });
    return redirect(`/admin/users/${id}`, { notice: 'دامنه دسترسی به‌روز شد.' });
  });

  post('/admin/users/:id/status', (ctx) => {
    const actor = requireUserManager(ctx);
    const id = Number(ctx.params.id);
    chk(id !== actor.id, 'نمی‌توانید وضعیت حساب خودتان را تغییر دهید.');
    if (formString(ctx, 'action') === 'activate') activateUser(id, actor.id, ctx.ip);
    else disableUser(id, actor.id, formString(ctx, 'reason') || 'بدون دلیل ثبت‌شده', ctx.ip);
    return redirect(`/admin/users/${id}`, { notice: 'وضعیت حساب به‌روز شد؛ نشست‌های فعال حساب غیرفعال‌شده باطل شدند.' });
  });

  post('/admin/users/:id/password', async (ctx) => {
    const actor = requireUserManager(ctx);
    const id = Number(ctx.params.id);
    const password = formString(ctx, 'password');
    chk(password.length >= 8, 'رمز باید حداقل ۸ نویسه باشد.');
    db().run('UPDATE app_user SET password_hash = ? WHERE id = ?', [await hashPassword(password), id]);
    audit({ actorId: actor.id, action: 'user.password_reset', entityKind: 'user', entityId: id, ip: ctx.ip });
    return redirect(`/admin/users/${id}`, { notice: 'رمز عبور تغییر کرد.' });
  });

  post('/admin/invitations', (ctx) => {
    const actor = requireUserManager(ctx);
    const mobile = formString(ctx, 'mobile');
    const email = formString(ctx, 'email');
    chk(Boolean(mobile || email), 'موبایل یا ایمیل دعوت را وارد کنید.');
    const token = crypto.randomUUID();
    db().run('INSERT INTO invitation (token, mobile, email, role_code, invited_by, created_at) VALUES (?, ?, ?, ?, ?, ?)', [
      token,
      mobile || null,
      email || null,
      formString(ctx, 'role_code') || null,
      actor.id,
      now(),
    ]);
    audit({ actorId: actor.id, action: 'invitation.created', details: { mobile, email }, ip: ctx.ip });
    return redirect('/admin/users', { notice: 'دعوت ثبت شد؛ حساب متناظر پس از ساخت/ورود فعال می‌شود.' });
  });
}

function registerRoleRoutes(): void {
  get('/admin/roles', (ctx) => {
    requireAdmin(ctx);
    const roles = db().query<{ id: number; code: string; name_fa: string; scope_mode: string; is_system: number }, []>('SELECT * FROM role ORDER BY id').all();
    const roleRows = roles
      .map((r) => {
        const perms = db()
          .query<{ permission_code: string }, [number]>('SELECT permission_code FROM role_permission WHERE role_id = ? ORDER BY permission_code')
          .all(r.id)
          .map((p) => p.permission_code);
        return `<tr>
          <td><b>${esc(r.name_fa)}</b><br><span class="muted small">${esc(r.code)}</span></td>
          <td class="small">${esc(r.scope_mode === 'all' ? 'دامنه کامل' : 'فقط دامنه‌های واگذارشده')}</td>
          <td class="small">${perms.map((p) => `<code>${esc(p)}</code>`).join(' ') || '—'}</td>
          <td><form method="post" action="/admin/roles/${r.id}/permissions">${csrfInput(ctx)}
            <select name="permissions" multiple size="6" style="min-width:14rem">${PERMISSION_DEFS.map((p) => `<option value="${p.code}"${perms.includes(p.code) ? ' selected' : ''}>${esc(p.name_fa)}</option>`).join('')}</select>
            <button class="btn small" type="submit">ذخیره مجوزها</button></form></td>
        </tr>`;
      })
      .join('');
    return page(
      ctx,
      'نقش‌ها و مجوزها',
      `<div class="card"><h2>نقش سفارشی جدید</h2>
        <form method="post" action="/admin/roles">${csrfInput(ctx)}
          <div class="inline-fields">
            <div><label>کد نقش</label><input name="code" required></div>
            <div><label>نام فارسی</label><input name="name_fa" required></div>
          </div>
          <label>دامنه داده</label>
          <select name="scope_mode"><option value="granted">فقط دامنه‌های واگذارشده (پیش‌فرض بسته)</option><option value="all">همه دامنه‌ها</option></select>
          <label>مجوزها</label>
          <select name="permissions" multiple size="7">${PERMISSION_DEFS.map((p) => `<option value="${p.code}">${esc(p.name_fa)}</option>`).join('')}</select>
          <button class="btn" type="submit">ایجاد نقش</button>
        </form></div>
        <div class="card"><div class="table-wrap"><table>
          <thead><tr><th>نقش</th><th>دامنه</th><th>مجوزها</th><th>ویرایش</th></tr></thead><tbody>${roleRows}</tbody></table></div></div>`,
      true,
    );
  });

  post('/admin/roles', (ctx) => {
    const actor = requireAdmin(ctx);
    const code = formString(ctx, 'code').toLowerCase().replace(/[^a-z0-9_]/g, '_');
    const name = formString(ctx, 'name_fa');
    chk(code.length >= 2 && name.length >= 2, 'کد و نام نقش الزامی است.');
    let roleId: number;
    try {
      const res = db().run('INSERT INTO role (code, name_fa, is_system, scope_mode, created_at) VALUES (?, ?, 0, ?, ?)', [
        code,
        name,
        formString(ctx, 'scope_mode') === 'all' ? 'all' : 'granted',
        now(),
      ]);
      roleId = Number(res.lastInsertRowid);
    } catch {
      return redirect('/admin/roles', { error: 'کد نقش تکراری است.' });
    }
    for (const p of ctx.form.getAll('permissions')) {
      db().query('INSERT INTO role_permission (role_id, permission_code) VALUES (?, ?) ON CONFLICT DO NOTHING').run(roleId, String(p));
    }
    audit({ actorId: actor.id, action: 'role.created', entityKind: 'role', entityId: roleId, details: { code }, ip: ctx.ip });
    return redirect('/admin/roles', { notice: 'نقش ایجاد شد.' });
  });

  post('/admin/roles/:id/permissions', (ctx) => {
    const actor = requireAdmin(ctx);
    const id = Number(ctx.params.id);
    db().run('DELETE FROM role_permission WHERE role_id = ?', [id]);
    for (const p of ctx.form.getAll('permissions')) {
      db().query('INSERT INTO role_permission (role_id, permission_code) VALUES (?, ?) ON CONFLICT DO NOTHING').run(id, String(p));
    }
    audit({ actorId: actor.id, action: 'role.permissions_changed', entityKind: 'role', entityId: id, details: { count: ctx.form.getAll('permissions').length }, ip: ctx.ip });
    return redirect('/admin/roles', { notice: 'مجوزهای نقش ذخیره شد.' });
  });
}

function registerVisibilityRoutes(): void {
  get('/admin/visibility', (ctx) => {
    requireAdmin(ctx);
    const rates = db().query<{ id: number; item: string; market: string; rate_type: string; external_visible: number; market_external: number; published: number | null }, []>(
      `SELECT r.id, i.name_fa AS item, m.name_fa AS market, r.rate_type, r.external_visible, m.external_visible AS market_external,
              (SELECT COUNT(*) FROM cash_rate_version v WHERE v.rate_id=r.id AND v.status='published') AS published
       FROM cash_rate r JOIN item i ON i.id=r.item_id JOIN market m ON m.id=r.market_id ORDER BY r.id`,
    ).all();
    const routes = db().query<{ id: number; label: string; external_visible: number; published: number | null }, []>(
      `SELECT tr.id, si.name_fa || ' ' || sm.name_fa || ' ← ' || di.name_fa || ' ' || dm.name_fa AS label, tr.external_visible,
              (SELECT COUNT(*) FROM transfer_fee_version v WHERE v.route_id=tr.id AND v.status='published') AS published
       FROM transfer_route tr JOIN item si ON si.id=tr.source_item_id JOIN market sm ON sm.id=tr.source_market_id
       JOIN item di ON di.id=tr.dest_item_id JOIN market dm ON dm.id=tr.dest_market_id ORDER BY tr.id`,
    ).all();
    const rateRows = rates
      .map(
        (r) => `<tr><td>${esc(r.item)} — ${esc(r.market)} (${r.rate_type === 'buy' ? 'خرید' : 'فروش'})</td>
        <td>${r.published ? badge('منتشرشده', 'ok') : badge('بدون نسخه', 'muted')}</td>
        <td>${r.external_visible ? badge('فعال', 'ok') : badge('غیرفعال', 'muted')}</td>
        <td>${r.market_external ? badge('بازار بیرونی', 'info') : badge('بازار داخلی', 'warn')}</td>
        <td><form method="post" action="/admin/visibility" class="inline">${csrfInput(ctx)}
          <input type="hidden" name="kind" value="cash_rate"><input type="hidden" name="id" value="${r.id}">
          <input type="hidden" name="value" value="${r.external_visible ? '0' : '1'}">
          <button class="btn small ghost">${r.external_visible ? 'غیرفعال کردن' : 'فعال برای بیرون'}</button></form></td></tr>`,
      )
      .join('');
    const routeRows = routes
      .map(
        (r) => `<tr><td>${esc(r.label)}</td>
        <td>${r.published ? badge('منتشرشده', 'ok') : badge('بدون نسخه', 'muted')}</td>
        <td>${r.external_visible ? badge('فعال', 'ok') : badge('غیرفعال', 'muted')}</td>
        <td><form method="post" action="/admin/visibility" class="inline">${csrfInput(ctx)}
          <input type="hidden" name="kind" value="transfer_fee"><input type="hidden" name="id" value="${r.id}">
          <input type="hidden" name="value" value="${r.external_visible ? '0' : '1'}">
          <button class="btn small ghost">${r.external_visible ? 'غیرفعال کردن' : 'فعال برای بیرون'}</button></form></td></tr>`,
      )
      .join('');
    return page(
      ctx,
      'نمایش بیرونی',
      `<div class="card"><h2>نرخ نقدی</h2>
        <p class="hint">برای مشاهده بیرونی، هم نرخ/مسیر و هم بازار آن باید فعال باشند (D-10).</p>
        <div class="table-wrap"><table><thead><tr><th>نرخ</th><th>نسخه منتشرشده</th><th>نمایش بیرونی</th><th>بازار</th><th></th></tr></thead><tbody>${rateRows || '<tr><td colspan="5" class="muted">نرخی ثبت نشده.</td></tr>'}</tbody></table></div></div>
      <div class="card"><h2>مسیرهای حواله</h2>
        <div class="table-wrap"><table><thead><tr><th>مسیر</th><th>نسخه منتشرشده</th><th>نمایش بیرونی</th><th></th></tr></thead><tbody>${routeRows || '<tr><td colspan="4" class="muted">مسیری ثبت نشده.</td></tr>'}</tbody></table></div></div>`,
      true,
    );
  });

  post('/admin/visibility', (ctx) => {
    const actor = requireAdmin(ctx);
    const kind = formString(ctx, 'kind') === 'transfer_fee' ? 'transfer_fee' : 'cash_rate';
    const id = formInt(ctx, 'id') ?? 0;
    setExternalVisibility(actor, kind, id, formString(ctx, 'value') === '1', ctx.ip);
    return redirect('/admin/visibility', { notice: 'وضعیت نمایش بیرونی تغییر کرد.' });
  });
}

function registerSettingsRoutes(): void {
  get('/admin/settings', (ctx) => {
    requireAdmin(ctx);
    return page(
      ctx,
      'تنظیمات',
      `<form method="post" action="/admin/settings" class="card">${csrfInput(ctx)}
        <label for="stale">آستانه قدیمی‌شدن نرخ (دقیقه) — O-03</label>
        <input id="stale" name="stale_after_minutes" inputmode="numeric" value="${esc(setting('stale_after_minutes', '1440'))}">
        <label for="sep">جدایی ارسال‌کننده و تأییدکننده در مسیر عادی — A-05 / O-07</label>
        <select id="sep" name="enforce_separation">
          <option value="1"${setting('enforce_submitter_approver_separation', '1') === '1' ? ' selected' : ''}>فعال</option>
          <option value="0"${setting('enforce_submitter_approver_separation', '1') === '0' ? ' selected' : ''}>غیرفعال</option>
        </select>
        <label for="signup">سیاست ایجاد حساب</label>
        <select id="signup" name="signup_policy">
          <option value="invite"${setting('signup_policy', 'invite') === 'invite' ? ' selected' : ''}>دعوت / تأیید ادمین</option>
          <option value="admin_approval"${setting('signup_policy', 'invite') === 'admin_approval' ? ' selected' : ''}>درخواست و تأیید ادمین</option>
        </select>
        <label for="unit">واحد نمایش پیش‌فرض ریال/تومان — O-06</label>
        <input id="unit" name="display_currency" value="${esc(setting('display_currency', 'تومان'))}">
        <button class="btn" type="submit">ذخیره تنظیمات</button>
      </form>`,
    );
  });

  post('/admin/settings', (ctx) => {
    const actor = requireAdmin(ctx);
    const stale = Number(formString(ctx, 'stale_after_minutes'));
    chk(Number.isFinite(stale) && stale >= 5, 'آستانه قدیمی‌شدن باید حداقل ۵ دقیقه باشد.');
    setSetting('stale_after_minutes', String(Math.round(stale)));
    setSetting('enforce_submitter_approver_separation', formString(ctx, 'enforce_separation') === '0' ? '0' : '1');
    setSetting('signup_policy', formString(ctx, 'signup_policy') === 'admin_approval' ? 'admin_approval' : 'invite');
    setSetting('display_currency', formString(ctx, 'display_currency') || 'تومان');
    audit({ actorId: actor.id, action: 'settings.changed', details: { stale }, ip: ctx.ip });
    return redirect('/admin/settings', { notice: 'تنظیمات ذخیره شد.' });
  });

  get('/admin/audit', (ctx) => {
    const user = requireUser(ctx);
    if (!can(user, 'audit.view')) return redirect('/', { error: 'مجوز مشاهده سابقه حسابرسی را ندارید.' });
    const action = ctx.query('action');
    const rows = recentAudit(200, action || undefined)
      .map(
        (a) => `<tr>
          <td class="small">${esc(fmtDateTime(a.at))}</td>
          <td class="small">${esc(a.actor_name ?? '—')}</td>
          <td class="small"><code>${esc(a.action)}</code></td>
          <td class="small">${esc(a.entity_kind ?? '—')} ${a.entity_id ?? ''}</td>
          <td class="small">${esc(a.method ?? '—')}</td>
          <td class="small">${esc(a.reason ?? '')}</td>
          <td class="small muted">${esc((a.details ?? '').slice(0, 160))}</td>
        </tr>`,
      )
      .join('');
    return page(
      ctx,
      'سابقه حسابرسی',
      `<form method="get" action="/admin/audit" class="card filters">
        <div><label>نوع رویداد</label><input name="action" value="${esc(action)}" placeholder="cash_rate.published"></div>
        <div><button class="btn small" type="submit">فیلتر</button></div>
      </form>
      <div class="card"><div class="table-wrap"><table>
        <thead><tr><th>زمان</th><th>عامل</th><th>رویداد</th><th>موجودیت</th><th>روش</th><th>دلیل</th><th>جزئیات</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="7" class="muted">رویدادی نیست.</td></tr>'}</tbody></table></div></div>`,
      true,
    );
  });

  get('/admin/metrics', (ctx) => {
    requireAdmin(ctx);
    const m = pilotMetrics();
    const sec = (n: number | null) => (n === null ? '—' : n < 120 ? `${Math.round(n)} ثانیه` : `${Math.round(n / 60)} دقیقه`);
    const perOp = m.perOperator
      .map((o) => `<tr><td>${esc(o.name)}</td><td class="num">${o.submissions}</td><td>${sec(o.formOpenToSubmit.median)}</td><td>${sec(o.formOpenToSubmit.p90)}</td></tr>`)
      .join('');
    return page(
      ctx,
      'سنجش زمان‌های پایلوت',
      `<div class="card">
        <p class="hint">زمان انتظار در صف و فاصله تأیید تا انتشار مستقل گزارش می‌شوند (G-2).</p>
        <div class="table-wrap"><table>
          <thead><tr><th>شاخص</th><th>تعداد</th><th>میانه</th><th>صدک ۹۰</th></tr></thead>
          <tbody>
            <tr><td>باز شدن فرم تا ثبت موفق</td><td class="num">${m.formToSubmit.count}</td><td>${sec(m.formToSubmit.median)}</td><td>${sec(m.formToSubmit.p90)}</td></tr>
            <tr><td>انتظار در صف (ارسال تا تصمیم)</td><td class="num">${m.queueWait.count}</td><td>${sec(m.queueWait.median)}</td><td>${sec(m.queueWait.p90)}</td></tr>
            <tr><td>تصمیم تا انتشار</td><td class="num">${m.approveToPublish.count}</td><td>${sec(m.approveToPublish.median)}</td><td>${sec(m.approveToPublish.p90)}</td></tr>
            <tr><td>ارسال تا انتشار</td><td class="num">${m.submitToPublish.count}</td><td>${sec(m.submitToPublish.median)}</td><td>${sec(m.submitToPublish.p90)}</td></tr>
          </tbody></table></div>
      </div>
      <div class="card"><h2>به تفکیک اپراتور</h2>
        <table><thead><tr><th>اپراتور</th><th>ثبت‌ها</th><th>میانه باز شدن تا ثبت</th><th>صدک ۹۰</th></tr></thead>
        <tbody>${perOp || '<tr><td colspan="4" class="muted">داده‌ای نیست.</td></tr>'}</tbody></table>
      </div>
      <div class="card">
        <p>پیشنهاد در انتظار: <b class="num">${m.pendingCount}</b> — برگشت‌خورده: <b class="num">${m.returnedCount}</b> — نسخه منتشرشده: <b class="num">${m.publishedCount}</b></p>
      </div>`,
      true,
    );
  });
}
