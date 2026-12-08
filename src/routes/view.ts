import { get, page, requireUser, HttpError } from '../http';
import { db, staleMinutes } from '../db';
import { allowedMarketIds, allowedRouteIds, can, canViewCashRate, canViewRoute, externalOnly } from '../rbac';
import { audit } from '../audit';
import { badge, esc, fmtAgo, fmtDateTime, lineChart, moneyCell, percentCell, selectOptions } from '../ui';
import { decimalValue, formatMoney, rialTomanNote } from '../money';
import { feeBaseLabel, findRouteByEnds } from '../workflow';

const fmtNum = (v: number): string =>
  new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 }).format(v);

export type CashListItem = {
  id: number;
  item: string;
  item_kind: string;
  market: string;
  market_id: number;
  unit: string;
  quote: string;
  rate_type: 'buy' | 'sell';
  base_amount: number | null;
  price: number | null;
  published_at: string | null;
  version_number: number | null;
  external_visible: number;
  current_version_id: number | null;
};

export function cashListFor(user: import('../db').UserRow, opts: { external: boolean; itemId?: number | null; marketId?: number | null; q?: string }): CashListItem[] {
  const ids = allowedMarketIds(user, opts.external);
  if (ids !== 'all' && ids.length === 0) return [];
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (ids !== 'all') {
    where.push(`r.market_id IN (${ids.map(() => '?').join(',')})`);
    params.push(...ids);
  }
  if (opts.itemId) {
    where.push('r.item_id = ?');
    params.push(opts.itemId);
  }
  if (opts.marketId) {
    where.push('r.market_id = ?');
    params.push(opts.marketId);
  }
  if (opts.q) {
    where.push('(i.name_fa LIKE ? OR m.name_fa LIKE ? OR i.code LIKE ?)');
    params.push(`%${opts.q}%`, `%${opts.q}%`, `%${opts.q}%`);
  }
  if (opts.external) where.push('r.external_visible = 1 AND m.external_visible = 1');
  const sql = `SELECT r.id, i.name_fa AS item, i.kind AS item_kind, m.name_fa AS market, m.id AS market_id,
      u.name_fa AS unit, q.name_fa AS quote, r.rate_type, r.external_visible, r.current_version_id,
      v.base_amount, v.price, v.published_at, v.version_number
    FROM cash_rate r
    JOIN item i ON i.id = r.item_id JOIN market m ON m.id = r.market_id
    JOIN item_unit u ON u.id = r.unit_id JOIN item q ON q.id = r.quote_item_id
    LEFT JOIN cash_rate_version v ON v.id = r.current_version_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY m.id, i.kind, i.id, r.rate_type`;
  return db().query<CashListItem, (string | number)[]>(sql).all(...params);
}

export function isStale(publishedAt: string | null): boolean {
  if (!publishedAt) return false;
  return Date.now() - new Date(publishedAt).getTime() > staleMinutes() * 60_000;
}

export type CashStreamRow = {
  id: number;
  item_id: number;
  market_id: number;
  unit_id: number;
  quote_item_id: number;
  rate_type: 'buy' | 'sell';
  external_visible: number;
  current_version_id: number | null;
  created_at: string;
  item: string;
  item_kind: string;
  market: string;
  unit: string;
  quote: string;
};

export type TransferRouteRow = {
  id: number;
  source_item_id: number;
  source_market_id: number;
  dest_item_id: number;
  dest_market_id: number;
  external_visible: number;
  current_fee_version_id: number | null;
  si: string;
  sm: string;
  di: string;
  dm: string;
};

/** یک مسیر حواله همراه نام ارز و بازار مبدأ و مقصد */
export function loadTransferRoute(id: number): TransferRouteRow | null {
  return (
    db()
      .query<TransferRouteRow, [number]>(
        `SELECT tr.*, si.name_fa AS si, sm.name_fa AS sm, di.name_fa AS di, dm.name_fa AS dm
         FROM transfer_route tr JOIN item si ON si.id = tr.source_item_id JOIN market sm ON sm.id = tr.source_market_id
         JOIN item di ON di.id = tr.dest_item_id JOIN market dm ON dm.id = tr.dest_market_id WHERE tr.id = ?`,
      )
      .get(id) ?? null
  );
}

/** یک جریان نرخ نقدی همراه نام قلم، بازار، واحد و ارز مظنه */
export function loadCashStream(id: number): CashStreamRow | null {
  return (
    db()
      .query<CashStreamRow, [number]>(
        `SELECT r.*, i.name_fa AS item, i.kind AS item_kind, m.name_fa AS market, u.name_fa AS unit, q.name_fa AS quote
         FROM cash_rate r JOIN item i ON i.id = r.item_id JOIN market m ON m.id = r.market_id
         JOIN item_unit u ON u.id = r.unit_id JOIN item q ON q.id = r.quote_item_id WHERE r.id = ?`,
      )
      .get(id) ?? null
  );
}

function kindLabel(kind: string): string {
  return kind === 'gold' ? 'طلا' : kind === 'crypto' ? 'رمزارز' : kind === 'fiat' ? 'ارز فیات' : 'واحد';
}

function filtersBar(opts: { action: string; items: { id: number; label: string }[]; markets: { id: number; label: string }[]; itemId?: string; marketId?: string; q?: string }): string {
  return `<form method="get" action="${esc(opts.action)}" class="card filters">
    <div><label for="item">قلم / ارز</label><select id="item" name="item">${selectOptions(opts.items, opts.itemId, 'همه اقلام')}</select></div>
    <div><label for="market">بازار</label><select id="market" name="market">${selectOptions(opts.markets, opts.marketId, 'همه بازارها')}</select></div>
    <div><label for="q">جست‌وجو</label><input id="q" name="q" value="${esc(opts.q ?? '')}" placeholder="نام قلم یا بازار">
      <button class="btn small" type="submit">اعمال فیلتر</button></div>
  </form>`;
}

export function registerViewRoutes(): void {
  get('/view', (ctx) => {
    const user = requireUser(ctx);
    const external = externalOnly(user);
    const perm = external ? 'cash.view.external' : 'cash.view.internal';
    if (!can(user, perm)) throw new HttpError(403, 'مجوز مشاهده نرخ نقدی را ندارید.');
    const itemId = ctx.qint('item');
    const marketId = ctx.qint('market');
    const q = ctx.query('q');
    const rows = cashListFor(user, { external, itemId, marketId, q });

    const items = db()
      .query<{ id: number; label: string }, []>(`SELECT id, name_fa AS label FROM item WHERE active = 1 ORDER BY kind, id`)
      .all();
    const marketIds = allowedMarketIds(user, external);
    const allMarkets = db()
      .query<{ id: number; label: string }, []>(`SELECT id, name_fa AS label FROM market WHERE active = 1 ORDER BY id`)
      .all();
    const visibleMarkets = marketIds === 'all' ? allMarkets : allMarkets.filter((m) => marketIds.includes(m.id));

    const tableRows = rows
      .map((r) => {
        const stale = r.price !== null && isStale(r.published_at);
        const noRate = r.current_version_id === null;
        return `<tr>
          <td>${esc(r.item)} <span class="muted small">(${esc(kindLabel(r.item_kind))})</span></td>
          <td>${esc(r.market)}</td>
          <td>${r.rate_type === 'buy' ? badge('خرید', 'info') : badge('فروش', 'muted')}</td>
          <td>${esc(formatMoney(r.base_amount ?? 0))} ${esc(r.unit)}</td>
          <td>${
            noRate
              ? badge('بدون نرخ', 'warn')
              : `${moneyCell(r.price, r.quote)} ${esc(r.quote)}${rialTomanNote(r.quote, r.price ?? 0) ? `<br><span class="small muted">${esc(rialTomanNote(r.quote, r.price ?? 0) as string)}</span>` : ''}`
          }</td>
          <td class="small">${noRate ? '—' : esc(fmtDateTime(r.published_at)) + '<br><span class="muted">' + esc(fmtAgo(r.published_at)) + '</span>'}</td>
          <td>${noRate ? badge('بدون نرخ', 'warn') : stale ? badge('نرخ قدیمی', 'danger') : badge('جاری', 'ok')}</td>
          <td><a href="/view/cash/${r.id}">نمودار</a></td>
        </tr>`;
      })
      .join('');

    // بازارهای فعالی که برای قلم انتخابی هیچ نرخی ندارند: بدون نرخ (بدون ارث‌بری از سطح بالاتر)
    const marketsWithStreams = new Set(rows.map((r) => r.market_id));
    const noRateMarkets = visibleMarkets.filter((m) => !marketsWithStreams.has(m.id));

    const externalHint = external
      ? '<p class="hint">شما به‌عنوان مشاهده‌کننده بیرونی فقط نرخ‌هایی را می‌بینید که برای بیرون فعال شده‌اند و در دامنه مجاز حساب شما هستند.</p>'
      : '<p class="hint">شهر بدون نرخ اختصاصی «بدون نرخ» نمایش می‌دهد و نرخ منطقه یا کشور جایگزین آن نمی‌شود (A-02).</p>';

    return page(
      ctx,
      'نرخ نقدی',
      `${filtersBar({ action: '/view', items, markets: visibleMarkets, itemId: String(itemId ?? ''), marketId: String(marketId ?? ''), q })}
      <div class="card">
        <div class="muted small">آستانه قدیمی‌شدن: ${staleMinutes()} دقیقه (قابل تنظیم توسط ادمین) — ${esc(fmtDateTime(new Date().toISOString()))}</div>
        ${externalHint}
        <div class="table-wrap"><table>
          <thead><tr><th>قلم</th><th>بازار</th><th>نوع</th><th>مقدار پایه</th><th>آخرین نرخ منتشرشده</th><th>زمان انتشار</th><th>وضعیت</th><th></th></tr></thead>
          <tbody>${tableRows || '<tr><td colspan="8" class="muted">نرخی در دامنه دسترسی شما نیست.</td></tr>'}</tbody>
        </table></div>
        ${
          noRateMarkets.length
            ? `<h2>بازارهای بدون نرخ</h2><ul class="small">${noRateMarkets
                .map((m) => `<li>${esc(m.label)} — ${badge('بدون نرخ', 'warn')}</li>`)
                .join('')}</ul>`
            : ''
        }
      </div>`,
      true,
    );
  });

  get('/view/cash/:id', (ctx) => {
    const user = requireUser(ctx);
    const external = externalOnly(user);
    const id = Number(ctx.params.id);
    const stream = loadCashStream(id);
    if (!stream) throw new HttpError(404, 'نرخ پیدا نشد.');
    const decision = canViewCashRate(user, stream, external);
    if (!decision.allowed) {
      audit({
        actorId: user.id,
        action: 'access.denied',
        entityKind: 'cash_rate',
        entityId: stream.id,
        method: 'view',
        reason: decision.reason ?? decision.origin,
        ip: ctx.ip,
      });
      throw new HttpError(403, decision.reason ?? 'دسترسی به این نرخ ندارید.');
    }
    const current = stream.current_version_id
      ? db()
          .query<{ price: number; base_amount: number; published_at: string | null; version_number: number }, [number]>(
            'SELECT price, base_amount, published_at, version_number FROM cash_rate_version WHERE id = ?',
          )
          .get(stream.current_version_id)
      : null;
    const history = db()
      .query<{ id: number; price: number; base_amount: number; published_at: string; version_number: number; change_reason: string | null; publish_method: string | null }, [number]>(
        `SELECT id, price, base_amount, published_at, version_number, change_reason, publish_method
         FROM cash_rate_version WHERE rate_id = ? AND status IN ('published','superseded') AND published_at IS NOT NULL
         ORDER BY published_at ASC`,
      )
      .all(stream.id);
    const chart = lineChart(
      [
        {
          label: 'نرخ منتشرشده',
          color: '#0f6b5f',
          points: history.map((h) => ({ t: h.published_at, v: decimalValue(h.price) / (h.base_amount / 10_000) })),
        },
      ],
      { title: `تاریخچه نرخ ${stream.item} در ${stream.market}`, unit: `${stream.quote} برای هر ${stream.unit}`, valueFormat: fmtNum },
    );
    const historyRows = [...history]
      .reverse()
      .map(
        (h) => `<tr>
          <td class="num">${h.version_number}</td>
          <td>${esc(formatMoney(h.base_amount))} ${esc(stream.unit)} → ${moneyCell(h.price, stream.quote)} ${esc(stream.quote)}</td>
          <td>${esc(fmtDateTime(h.published_at))}</td>
          <td class="small">${h.publish_method === 'direct' ? badge('مستقیم', 'info') : badge('تأییدشده', 'ok')}</td>
          <td class="small">${esc(h.change_reason ?? '—')}</td>
        </tr>`,
      )
      .join('');
    const stale = isStale(current?.published_at ?? null);
    return page(
      ctx,
      `نرخ ${stream.item} — ${stream.market}`,
      `<div class="card">
        <p>${esc(stream.item)} (${esc(kindLabel(stream.item_kind))}) در بازار ${esc(stream.market)} — نوع ${
          stream.rate_type === 'buy' ? 'خرید' : 'فروش'
        }</p>
        ${
          current
            ? `<p class="stat"><span class="label">آخرین نرخ منتشرشده</span><br>
                 <span class="value">${esc(formatMoney(current.base_amount))} ${esc(stream.unit)} = ${moneyCell(current.price, stream.quote)} ${esc(stream.quote)}</span>
               </p>
               <p class="small">زمان انتشار: ${esc(fmtDateTime(current.published_at))} (${esc(fmtAgo(current.published_at))})
               ${stale ? badge('نرخ قدیمی', 'danger') : badge('جاری', 'ok')}</p>`
            : `<p>${badge('بدون نرخ', 'warn')} — نسخه منتشرشده‌ای برای این نرخ وجود ندارد.</p>`
        }
        <p class="small muted">مبدأ دسترسی: ${esc(decision.origin)}</p>
      </div>
      ${chart}
      <div class="card">
        <h2>نسخه‌های منتشرشده</h2>
        <div class="table-wrap"><table>
          <thead><tr><th>نسخه</th><th>مقدار</th><th>زمان انتشار</th><th>روش</th><th>دلیل</th></tr></thead>
          <tbody>${historyRows || '<tr><td colspan="5" class="muted">تاریخچه‌ای نیست.</td></tr>'}</tbody>
        </table></div>
      </div>`,
      true,
    );
  });

  get('/transfers', (ctx) => {
    const user = requireUser(ctx);
    const external = externalOnly(user);
    const perm = external ? 'transfer.view.external' : 'transfer.view.internal';
    if (!can(user, perm)) throw new HttpError(403, 'مجوز مشاهده کارمزد حواله را ندارید.');
    const allowed = allowedRouteIds(user, external);
    if (allowed !== 'all' && allowed.length === 0) {
      return page(ctx, 'کارمزد حواله', '<div class="card"><p class="muted">مسیری در دامنه دسترسی شما نیست.</p></div>', true);
    }
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (allowed !== 'all') {
      where.push(`tr.id IN (${allowed.map(() => '?').join(',')})`);
      params.push(...allowed);
    }
    if (external) where.push('tr.external_visible = 1');
    const itemFilter = ctx.qint('item');
    if (itemFilter) {
      where.push('(tr.source_item_id = ? OR tr.dest_item_id = ?)');
      params.push(itemFilter, itemFilter);
    }
    const marketFilter = ctx.qint('market');
    if (marketFilter) {
      where.push('(tr.source_market_id = ? OR tr.dest_market_id = ?)');
      params.push(marketFilter, marketFilter);
    }
    const rows = db()
      .query<
        {
          id: number;
          si: string;
          sm: string;
          di: string;
          dm: string;
          fee_type: string | null;
          fixed_amount: number | null;
          currency: string | null;
          percent_bp: number | null;
          published_at: string | null;
          version_number: number | null;
          current_fee_version_id: number | null;
        },
        (string | number)[]
      >(
        `SELECT tr.id, si.name_fa AS si, sm.name_fa AS sm, di.name_fa AS di, dm.name_fa AS dm,
                v.fee_type, v.fixed_amount, cur.name_fa AS currency, v.percent_bp, v.published_at, v.version_number,
                tr.current_fee_version_id
         FROM transfer_route tr
         JOIN item si ON si.id = tr.source_item_id JOIN market sm ON sm.id = tr.source_market_id
         JOIN item di ON di.id = tr.dest_item_id JOIN market dm ON dm.id = tr.dest_market_id
         LEFT JOIN transfer_fee_version v ON v.id = tr.current_fee_version_id
         LEFT JOIN item cur ON cur.id = v.fee_currency_item_id
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
         ORDER BY tr.id`,
      )
      .all(...params);
    const items = db().query<{ id: number; label: string }, []>(`SELECT id, name_fa AS label FROM item WHERE active=1 ORDER BY kind, id`).all();
    const marketIds = allowedMarketIds(user, external);
    const allMarkets = db().query<{ id: number; label: string }, []>(`SELECT id, name_fa AS label FROM market WHERE active=1 ORDER BY id`).all();
    const markets = marketIds === 'all' ? allMarkets : allMarkets.filter((m) => marketIds.includes(m.id));
    const body = rows
      .map((r) => {
        const noFee = r.current_fee_version_id === null;
        const stale = r.published_at ? isStale(r.published_at) : false;
        const fee = r.fee_type === 'fixed'
          ? `${moneyCell(r.fixed_amount, r.currency)} ${esc(r.currency ?? '')}`
          : r.fee_type === 'percent'
            ? `${percentCell(r.percent_bp)} از ${esc(feeBaseLabel())}`
            : badge('بدون کارمزد', 'warn');
        return `<tr>
          <td><b>${esc(r.si)}</b> ${esc(r.sm)} <span class="muted">←</span> <b>${esc(r.di)}</b> ${esc(r.dm)}</td>
          <td>${fee}</td>
          <td class="small">${noFee ? '—' : esc(fmtDateTime(r.published_at))}</td>
          <td>${noFee ? badge('بدون کارمزد', 'warn') : stale ? badge('قدیمی', 'danger') : badge('جاری', 'ok')}</td>
          <td><a href="/transfers/${r.id}">جزئیات و نمودار</a></td>
        </tr>`;
      })
      .join('');
    return page(
      ctx,
      'کارمزد حواله',
      `${filtersBar({ action: '/transfers', items, markets, itemId: String(itemFilter ?? ''), marketId: String(marketFilter ?? '') })}
      <div class="card">
        <p class="hint">هر مسیر جهت‌دار است: «دلار تهران ← دلار دبی» و مسیر معکوس دو مسیر مستقل‌اند. فقط کارمزد منتشرشده نمایش داده می‌شود.</p>
        <div class="table-wrap"><table>
          <thead><tr><th>مسیر (مبدأ ← مقصد)</th><th>کارمزد منتشرشده</th><th>زمان انتشار</th><th>وضعیت</th><th></th></tr></thead>
          <tbody>${body || '<tr><td colspan="5" class="muted">مسیری در دامنه دسترسی شما نیست.</td></tr>'}</tbody>
        </table></div>
      </div>`,
      true,
    );
  });

  get('/transfers/:id', (ctx) => {
    const user = requireUser(ctx);
    const external = externalOnly(user);
    const id = Number(ctx.params.id);
    const route = loadTransferRoute(id);
    if (!route) throw new HttpError(404, 'مسیر پیدا نشد.');
    const decision = canViewRoute(user, route, external);
    if (!decision.allowed) {
      audit({ actorId: user.id, action: 'access.denied', entityKind: 'transfer_route', entityId: id, method: 'view', reason: decision.reason ?? decision.origin, ip: ctx.ip });
      throw new HttpError(403, decision.reason ?? 'دسترسی به این مسیر ندارید.');
    }
    const current = route.current_fee_version_id
      ? db()
          .query<{ fee_type: 'fixed' | 'percent'; fixed_amount: number | null; currency: string | null; percent_bp: number | null; published_at: string; version_number: number }, [number]>(
            `SELECT v.fee_type, v.fixed_amount, cur.name_fa AS currency, v.percent_bp, v.published_at, v.version_number
             FROM transfer_fee_version v LEFT JOIN item cur ON cur.id = v.fee_currency_item_id WHERE v.id = ?`,
          )
          .get(route.current_fee_version_id)
      : null;
    const history = db()
      .query<{ id: number; fee_type: 'fixed' | 'percent'; fixed_amount: number | null; currency: string | null; percent_bp: number | null; published_at: string; version_number: number; change_reason: string | null; publish_method: string | null }, [number]>(
        `SELECT v.id, v.fee_type, v.fixed_amount, cur.name_fa AS currency, v.percent_bp, v.published_at, v.version_number,
                v.change_reason, v.publish_method
         FROM transfer_fee_version v LEFT JOIN item cur ON cur.id = v.fee_currency_item_id
         WHERE v.route_id = ? AND v.status IN ('published','superseded') AND v.published_at IS NOT NULL
         ORDER BY v.published_at ASC`,
      )
      .all(id);
    const reverse = findRouteByEnds({
      sourceItemId: route.dest_item_id,
      sourceMarketId: route.dest_market_id,
      destItemId: route.source_item_id,
      destMarketId: route.source_market_id,
    });

    const fixedPoints = history
      .filter((h) => h.fee_type === 'fixed' && h.fixed_amount !== null)
      .map((h) => ({ t: h.published_at, v: decimalValue(h.fixed_amount!) }));
    const percentPoints = history
      .filter((h) => h.fee_type === 'percent' && h.percent_bp !== null)
      .map((h) => ({ t: h.published_at, v: (h.percent_bp ?? 0) / 100 }));
    const currencyLabel = history.find((h) => h.currency)?.currency ?? '';
    const historyRows = [...history]
      .reverse()
      .map(
        (h) => `<tr>
          <td class="num">${h.version_number}</td>
          <td>${h.fee_type === 'fixed' ? `${moneyCell(h.fixed_amount, h.currency)} ${esc(h.currency ?? '')}` : `${percentCell(h.percent_bp)} از ${esc(feeBaseLabel())}`}</td>
          <td>${esc(fmtDateTime(h.published_at))}</td>
          <td class="small">${h.publish_method === 'direct' ? badge('مستقیم', 'info') : badge('تأییدشده', 'ok')}</td>
          <td class="small">${esc(h.change_reason ?? '—')}</td>
        </tr>`,
      )
      .join('');
    return page(
      ctx,
      'کارمزد مسیر حواله',
      `<div class="card">
        <p><b>${esc(route.si)} ${esc(route.sm)}</b> <span class="muted">←</span> <b>${esc(route.di)} ${esc(route.dm)}</b></p>
        <p class="small muted">مبدأ: ${esc(route.si)} — ${esc(route.sm)} | مقصد: ${esc(route.di)} — ${esc(route.dm)}</p>
        ${
          current
            ? `<p class="stat"><span class="label">کارمزد منتشرشده</span><br><span class="value">${
                current.fee_type === 'fixed'
                  ? `${moneyCell(current.fixed_amount, current.currency)} ${esc(current.currency ?? '')}`
                  : `${percentCell(current.percent_bp)} از ${esc(feeBaseLabel())}`
              }</span></p>
               <p class="small">زمان انتشار: ${esc(fmtDateTime(current.published_at))} ${isStale(current.published_at) ? badge('قدیمی', 'danger') : badge('جاری', 'ok')}</p>`
            : `<p>${badge('بدون کارمزد', 'warn')} — کارمزد منتشرشده‌ای برای این مسیر نیست.</p>`
        }
        <p class="small muted">مبدأ دسترسی: ${esc(decision.origin)}</p>
        <p class="small muted">قیمت تبدیل و مبلغ دریافتی مقصد در این نسخه نمایش داده نمی‌شود (D-03).</p>
        ${reverse ? `<p class="small">مسیر معکوس (مستقل): <a href="/transfers/${reverse.id}">${esc(route.di)} ${esc(route.dm)} ← ${esc(route.si)} ${esc(route.sm)}</a></p>` : ''}
      </div>
      ${lineChart([{ label: 'کارمزد ثابت', color: '#175cd3', points: fixedPoints }], {
        title: `کارمزد ثابت (${currencyLabel})`,
        unit: currencyLabel,
        valueFormat: fmtNum,
      })}
      ${lineChart([{ label: 'کارمزد درصدی', color: '#b54708', points: percentPoints }], {
        title: `کارمزد درصدی از ${feeBaseLabel()}`,
        unit: 'درصد',
        valueFormat: (v) => `${fmtNum(v)}٪`,
      })}
      <div class="card">
        <h2>نسخه‌های منتشرشده</h2>
        <div class="table-wrap"><table>
          <thead><tr><th>نسخه</th><th>کارمزد</th><th>زمان انتشار</th><th>روش</th><th>دلیل</th></tr></thead>
          <tbody>${historyRows || '<tr><td colspan="5" class="muted">تاریخچه‌ای نیست.</td></tr>'}</tbody>
        </table></div>
      </div>`,
      true,
    );
  });
}
