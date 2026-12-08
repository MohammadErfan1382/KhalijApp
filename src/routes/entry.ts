import { get, post, page, redirect, formString, formInt, requireUser, type Ctx } from '../http';
import { db } from '../db';
import { config } from '../config';
import { allowedMarketIds, can, scopeDecision } from '../rbac';
import { saveCashVersion, saveFeeVersion, submitCashDraft, WorkflowError, type CashInput } from '../workflow';
import { recordTiming } from '../metrics';
import { badge, csrfInput, esc, fmtDateTime, moneyCell, selectOptions } from '../ui';
import { formatMoney } from '../money';
import type { UserRow } from '../db';

type Option = { id: number; label: string; itemId?: number };

function itemsList(): Option[] {
  return db()
    .query<Option, []>(`SELECT id, name_fa AS label FROM item WHERE active = 1 ORDER BY kind, id`)
    .all();
}

function marketsForUser(user: UserRow): Option[] {
  const ids = allowedMarketIds(user, false);
  const rows = db()
    .query<{ id: number; label: string }, []>(`SELECT id, name_fa AS label FROM market WHERE active = 1 ORDER BY id`)
    .all();
  return ids === 'all' ? rows : rows.filter((r) => ids.includes(r.id));
}

function unitsList(): { id: number; label: string; itemId: number }[] {
  return db()
    .query<{ id: number; label: string; itemId: number }, []>(
      `SELECT u.id, u.name_fa || ' — ' || i.name_fa AS label, u.item_id AS itemId
       FROM item_unit u JOIN item i ON i.id = u.item_id WHERE u.active = 1 AND i.active = 1 ORDER BY u.item_id, u.id`,
    )
    .all();
}

function quoteItems(): Option[] {
  return db()
    .query<Option, []>(`SELECT id, name_fa AS label FROM item WHERE active = 1 AND kind = 'fiat' ORDER BY id`)
    .all();
}

function cashForm(
  ctx: Ctx,
  opts: {
    title: string;
    action: string;
    mode: 'create' | 'revise';
    values?: Record<string, string>;
    error?: string;
    streamInfo?: { item: string; market: string; unit: string; quote: string; rateType: string };
  },
): Response {
  const user = ctx.user!;
  const values = opts.values ?? {};
  const itemId = values.item_id ?? ctx.query('item');
  const marketId = values.market_id ?? ctx.query('market');
  const directAllowed = can(user, 'cash.publish.direct');
  const formRef = values.form_ref ?? crypto.randomUUID();
  const idemKey = values.idempotency_key ?? crypto.randomUUID();
  if (opts.mode === 'create') {
    recordTiming({ name: 'cash_rate.form_opened', userId: user.id, ref: formRef });
  }
  const itemOpts = selectOptions(itemsList(), itemId, 'انتخاب قلم…');
  const marketOpts = selectOptions(marketsForUser(user), marketId, 'انتخاب بازار…');
  const unitOpts = selectOptions(unitsList().map((u) => ({ id: u.id, label: u.label })), values.unit_id, 'انتخاب واحد…');
  const quoteOpts = selectOptions(quoteItems(), values.quote_item_id, 'انتخاب ارز مظنه…');
  const rateType = values.rate_type ?? 'buy';

  const identityBlock = opts.mode === 'revise' && opts.streamInfo
    ? `<div class="route-box">
        <h3>قلم و بازار این نرخ</h3>
        <p class="small">${esc(opts.streamInfo.item)} — ${esc(opts.streamInfo.market)} — واحد ${esc(opts.streamInfo.unit)} — مظنه ${esc(
          opts.streamInfo.quote,
        )} — ${esc(opts.streamInfo.rateType)}</p>
        <input type="hidden" name="item_id" value="${esc(values.item_id)}">
        <input type="hidden" name="market_id" value="${esc(values.market_id)}">
        <input type="hidden" name="unit_id" value="${esc(values.unit_id)}">
        <input type="hidden" name="quote_item_id" value="${esc(values.quote_item_id)}">
        <input type="hidden" name="rate_type" value="${esc(values.rate_type)}">
      </div>`
    : `<label for="item_id">قلم</label><select id="item_id" name="item_id" required>${itemOpts}</select>
       <label for="market_id">بازار</label><select id="market_id" name="market_id" required>${marketOpts}</select>
       <div class="inline-fields">
         <div><label for="unit_id">واحد قیمت‌گذاری</label><select id="unit_id" name="unit_id" required>${unitOpts}</select></div>
         <div><label for="quote_item_id">ارز مظنه</label><select id="quote_item_id" name="quote_item_id" required>${quoteOpts}</select></div>
       </div>
       <label for="rate_type">نوع نرخ</label>
       <select id="rate_type" name="rate_type">
         <option value="buy"${rateType === 'buy' ? ' selected' : ''}>خرید</option>
         <option value="sell"${rateType === 'sell' ? ' selected' : ''}>فروش</option>
       </select>`;

  const submitLabel = directAllowed ? 'ثبت و انتشار مستقیم' : 'ثبت و ارسال برای تأیید';

  const response = page(
    ctx,
    opts.title,
    `${opts.error ? `<div class="flash flash-err">${esc(opts.error)}</div>` : ''}
    <form method="post" action="${esc(opts.action)}" class="card">
      ${csrfInput(ctx)}
      <input type="hidden" name="form_ref" value="${esc(formRef)}">
      <input type="hidden" name="idempotency_key" value="${esc(idemKey)}">
      ${identityBlock}
      <label for="base_amount">مقدار پایه</label>
      <input id="base_amount" name="base_amount" inputmode="decimal" value="${esc(values.base_amount ?? '1')}" required>
      <p class="hint">مثلاً برای یک دلار مقدار پایه ۱ و برای هر ۱۰۰ واحد ۱۰۰ است.</p>
      <label for="price">مبلغ نرخ (به ارز مظنه)</label>
      <input id="price" name="price" inputmode="decimal" value="${esc(values.price ?? '')}" required>
      <p class="hint">ریال و تومان در ثبت صریح‌اند: ارز مظنه را دقیقاً «ریال» یا «تومان» انتخاب کنید.</p>
      <label for="change_reason">دلیل / توضیح تغییر (برای اصلاح نسخه منتشرشده الزامی است)</label>
      <input id="change_reason" name="change_reason" value="${esc(values.change_reason ?? '')}">
      <div class="actions">
        <button class="btn" name="mode" value="${directAllowed ? 'direct' : 'submit'}" type="submit">${submitLabel}</button>
        <button class="btn ghost" name="mode" value="submit" type="submit">ثبت و ارسال برای تأیید</button>
        <button class="btn ghost" name="mode" value="draft" type="submit">ذخیره پیش‌نویس</button>
      </div>
      ${directAllowed
        ? `<label for="direct_reason">دلیل انتشار مستقیم (برای ثبت مستقیم الزامی)</label>
           <input id="direct_reason" name="direct_reason" value="${esc(values.direct_reason ?? '')}">`
        : ''}
    </form>`,
  );
  // خطای اعتبارسنجی با کد ۴۰۰ برگردانده می‌شود تا رفتار API و فرم یکسان باشد
  return opts.error ? new Response(response.body, { status: 400, headers: response.headers }) : response;
}

export function registerEntryRoutes(): void {
  get('/rates/new', (ctx) => {
    const user = requireUser(ctx);
    if (!can(user, 'cash.submit') && !can(user, 'cash.publish.direct')) {
      return redirect('/', { error: 'مجوز ثبت نرخ را ندارید.' });
    }
    return cashForm(ctx, { title: 'ثبت نرخ نقدی', action: '/rates/new', mode: 'create' });
  });

  post('/rates/new', (ctx) => {
    const user = requireUser(ctx);
    const mode = formString(ctx, 'mode');
    const input: CashInput = {
      itemId: formInt(ctx, 'item_id') ?? 0,
      marketId: formInt(ctx, 'market_id') ?? 0,
      unitId: formInt(ctx, 'unit_id') ?? 0,
      quoteItemId: formInt(ctx, 'quote_item_id') ?? 0,
      rateType: (formString(ctx, 'rate_type') === 'sell' ? 'sell' : 'buy') as 'buy' | 'sell',
      baseAmount: formString(ctx, 'base_amount'),
      price: formString(ctx, 'price'),
      changeReason: formString(ctx, 'change_reason'),
      formRef: formString(ctx, 'form_ref'),
      idempotencyKey: formString(ctx, 'idempotency_key'),
    };
    try {
      if (mode === 'direct') {
        const result = saveCashVersion(user, input, 'direct', {
          directReason: formString(ctx, 'direct_reason'),
          ip: ctx.ip,
        });
        return redirect(`/view/cash/${result.rateId}`, {
          notice: result.replayed ? 'این درخواست قبلاً ثبت شده بود.' : `نرخ مستقیم منتشر شد (نسخه ${result.versionNumber}).`,
        });
      }
      const result = saveCashVersion(user, input, mode === 'draft' ? 'draft' : 'submit', { ip: ctx.ip });
      if (mode === 'draft') {
        return redirect(`/rates/${result.rateId}`, { notice: `پیش‌نویس نسخه ${result.versionNumber} ذخیره شد.` });
      }
      return redirect('/approvals', {
        notice: result.replayed ? 'این درخواست قبلاً ثبت شده بود.' : `نسخه ${result.versionNumber} برای تأیید ارسال شد.`,
      });
    } catch (e) {
      if (e instanceof WorkflowError) {
        return cashForm(ctx, {
          title: 'ثبت نرخ نقدی',
          action: '/rates/new',
          mode: 'create',
          error: e.message,
          values: Object.fromEntries(
            Object.entries({
              item_id: String(input.itemId),
              market_id: String(input.marketId),
              unit_id: String(input.unitId),
              quote_item_id: String(input.quoteItemId),
              rate_type: input.rateType,
              base_amount: String(input.baseAmount),
              price: String(input.price),
              change_reason: input.changeReason ?? '',
              direct_reason: formString(ctx, 'direct_reason'),
              form_ref: input.formRef ?? '',
              idempotency_key: formString(ctx, 'idempotency_key'),
              mode: 'submit',
            }),
          ),
        });
      }
      throw e;
    }
  });

  // ---------- جزئیات و نسخه‌بندی نرخ نقدی ----------
  get('/rates/:id', (ctx) => {
    const user = requireUser(ctx);
    const id = Number(ctx.params.id);
    const rate = db()
      .query<
        {
          id: number;
          item_id: number;
          item: string;
          market: string;
          market_id: number;
          unit: string;
          quote: string;
          rate_type: string;
          external_visible: number;
          current_version_id: number | null;
          price: number | null;
          published_at: string | null;
          version_number: number | null;
        },
        [number]
      >(
        `SELECT r.*, i.name_fa AS item, m.name_fa AS market, u.name_fa AS unit, q.name_fa AS quote,
                v.price, v.published_at, v.version_number
         FROM cash_rate r JOIN item i ON i.id = r.item_id JOIN market m ON m.id = r.market_id
         JOIN item_unit u ON u.id = r.unit_id JOIN item q ON q.id = r.quote_item_id
         LEFT JOIN cash_rate_version v ON v.id = r.current_version_id
         WHERE r.id = ?`,
      )
      .get(id);
    if (!rate) return redirect('/', { error: 'نرخ پیدا نشد.' });
    const access = scopeDecision(user, 'market', rate.market_id, false);
    if (!access.allowed && !can(user, 'admin.manage')) return redirect('/', { error: 'دسترسی به این نرخ ندارید.' });

    const versions = db()
      .query<
        {
          id: number;
          version_number: number;
          base_amount: number;
          price: number;
          status: string;
          change_reason: string | null;
          created_at: string;
          submitted_at: string | null;
          published_at: string | null;
          publish_method: string | null;
          direct_reason: string | null;
          author: string | null;
        },
        [number]
      >(
        `SELECT v.id, v.version_number, v.base_amount, v.price, v.status, v.change_reason, v.created_at,
                v.submitted_at, v.published_at, v.publish_method, v.direct_reason, u.full_name AS author
         FROM cash_rate_version v LEFT JOIN app_user u ON u.id = v.created_by
         WHERE v.rate_id = ? ORDER BY v.version_number DESC`,
      )
      .all(id);

    const statusBadge = (s: string) => {
      const map: Record<string, [string, 'ok' | 'warn' | 'danger' | 'muted' | 'info']> = {
        published: ['منتشرشده', 'ok'],
        pending: ['در انتظار تأیید', 'warn'],
        draft: ['پیش‌نویس', 'muted'],
        returned: ['برگشت‌خورده', 'danger'],
        superseded: ['جایگزین‌شده', 'muted'],
        rejected: ['ردشده', 'danger'],
      };
      const [t, tone] = map[s] ?? [s, 'muted'];
      return badge(t, tone);
    };

    const canSubmit = can(user, 'cash.submit');
    const draftVersion = versions.find((v) => v.status === 'draft');
    const rows = versions
      .map(
        (v) => `<tr>
          <td class="num">${v.version_number}</td>
          <td>${esc(formatMoney(v.base_amount))} × ${esc(rate.unit)} = ${moneyCell(v.price, rate.quote)}</td>
          <td>${statusBadge(v.status)}</td>
          <td class="small">${esc(v.change_reason ?? '—')}</td>
          <td class="small">${esc(v.author ?? '—')}<br>${esc(fmtDateTime(v.created_at))}</td>
          <td class="small">${v.publish_method === 'direct' ? badge('مستقیم', 'info') + ' ' + esc(v.direct_reason ?? '') : esc(fmtDateTime(v.published_at))}</td>
        </tr>`,
      )
      .join('');

    return page(
      ctx,
      `نرخ ${rate.item} — ${rate.market}`,
      `<div class="card">
        <p>${esc(rate.item)} در بازار ${esc(rate.market)}، واحد ${esc(rate.unit)}، مظنه ${esc(rate.quote)}، نوع ${
          rate.rate_type === 'buy' ? 'خرید' : 'فروش'
        }.</p>
        <p>آخرین نسخه منتشرشده: ${rate.current_version_id ? moneyCell(rate.price, rate.quote) + ' — ' + esc(fmtDateTime(rate.published_at)) : badge('بدون نرخ', 'warn')}</p>
        <p class="small muted">وضعیت نمایش بیرونی این نرخ: ${rate.external_visible ? badge('فعال برای بیرون', 'ok') : badge('غیرفعال برای بیرون', 'muted')}</p>
        <div class="actions">
          ${canSubmit && rate.current_version_id ? `<a class="btn" href="/rates/${id}/revise">اصلاح با نسخه جدید</a>` : ''}
          ${canSubmit && draftVersion ? `<form method="post" action="/rates/${id}/submit" class="inline">${csrfInput(ctx)}<input type="hidden" name="version_id" value="${draftVersion.id}"><button class="btn ghost" type="submit">ارسال پیش‌نویس برای تأیید</button></form>` : ''}
          ${can(user, 'cash.view.internal') || can(user, 'cash.view.external') ? `<a class="btn ghost" href="/view/cash/${id}">صفحه مشاهده و نمودار</a>` : ''}
        </div>
      </div>
      <div class="card">
        <h2>تاریخچه نسخه‌ها</h2>
        <div class="table-wrap"><table>
          <thead><tr><th>نسخه</th><th>مقدار</th><th>وضعیت</th><th>دلیل</th><th>ثبت‌کننده</th><th>انتشار</th></tr></thead>
          <tbody>${rows || '<tr><td colspan="6" class="muted">نسخه‌ای ثبت نشده است.</td></tr>'}</tbody>
        </table></div>
      </div>`,
      true,
    );
  });

  get('/rates/:id/revise', (ctx) => {
    const user = requireUser(ctx);
    const id = Number(ctx.params.id);
    const rate = db()
      .query<
        {
          id: number;
          market_id: number;
          item_id: number;
          unit_id: number;
          quote_item_id: number;
          rate_type: string;
          item: string;
          market: string;
          unit: string;
          quote: string;
          base_amount: number | null;
          price: number | null;
          external_visible: number;
        },
        [number]
      >(
        `SELECT r.*, i.name_fa AS item, m.name_fa AS market, u.name_fa AS unit, q.name_fa AS quote,
                v.base_amount, v.price
         FROM cash_rate r JOIN item i ON i.id = r.item_id JOIN market m ON m.id = r.market_id
         JOIN item_unit u ON u.id = r.unit_id JOIN item q ON q.id = r.quote_item_id
         LEFT JOIN cash_rate_version v ON v.id = r.current_version_id WHERE r.id = ?`,
      )
      .get(id);
    if (!rate) return redirect('/', { error: 'نرخ پیدا نشد.' });
    if (!can(user, 'cash.submit')) return redirect('/', { error: 'مجوز ثبت نرخ را ندارید.' });
    const access = scopeDecision(user, 'market', rate.market_id, false);
    if (!access.allowed) return redirect('/', { error: 'دسترسی به این بازار ندارید.' });
    return cashForm(ctx, {
      title: 'اصلاح نرخ با نسخه جدید',
      action: `/rates/${id}/revise`,
      mode: 'revise',
      values: {
        item_id: String(rate.item_id),
        market_id: String(rate.market_id),
        unit_id: String(rate.unit_id),
        quote_item_id: String(rate.quote_item_id),
        rate_type: rate.rate_type,
        base_amount: formatMoney(rate.base_amount ?? 1),
        price: formatMoney(rate.price ?? 0),
      },
      streamInfo: {
        item: rate.item,
        market: rate.market,
        unit: rate.unit,
        quote: rate.quote,
        rateType: rate.rate_type === 'buy' ? 'خرید' : 'فروش',
      },
    });
  });

  post('/rates/:id/revise', (ctx) => {
    const user = requireUser(ctx);
    const id = Number(ctx.params.id);
    const rate = db()
      .query<{ market_id: number; item_id: number; unit_id: number; quote_item_id: number; rate_type: 'buy' | 'sell'; item: string; market: string; unit: string; quote: string }, [number]>(
        `SELECT r.market_id, r.item_id, r.unit_id, r.quote_item_id, r.rate_type, i.name_fa AS item, m.name_fa AS market, u.name_fa AS unit, q.name_fa AS quote
         FROM cash_rate r JOIN item i ON i.id = r.item_id JOIN market m ON m.id = r.market_id
         JOIN item_unit u ON u.id = r.unit_id JOIN item q ON q.id = r.quote_item_id WHERE r.id = ?`,
      )
      .get(id);
    if (!rate) return redirect('/', { error: 'نرخ پیدا نشد.' });
    if (!can(user, 'cash.submit')) return redirect('/', { error: 'مجوز ثبت نرخ را ندارید.' });
    const mode = formString(ctx, 'mode') === 'draft' ? 'draft' : 'submit';
    const input: CashInput = {
      itemId: rate.item_id,
      marketId: rate.market_id,
      unitId: rate.unit_id,
      quoteItemId: rate.quote_item_id,
      rateType: rate.rate_type,
      baseAmount: formString(ctx, 'base_amount'),
      price: formString(ctx, 'price'),
      changeReason: formString(ctx, 'change_reason'),
      formRef: formString(ctx, 'form_ref'),
      idempotencyKey: formString(ctx, 'idempotency_key'),
    };
    try {
      const result = saveCashVersion(user, input, mode, { ip: ctx.ip });
      if (mode === 'draft') return redirect(`/rates/${id}`, { notice: 'پیش‌نویس نسخه جدید ذخیره شد.' });
      return redirect('/approvals', { notice: `نسخه ${result.versionNumber} برای تأیید ارسال شد.` });
    } catch (e) {
      if (e instanceof WorkflowError) {
        return cashForm(ctx, {
          title: 'اصلاح نرخ با نسخه جدید',
          action: `/rates/${id}/revise`,
          mode: 'revise',
          error: e.message,
          values: {
            item_id: String(rate.item_id),
            market_id: String(rate.market_id),
            unit_id: String(rate.unit_id),
            quote_item_id: String(rate.quote_item_id),
            rate_type: rate.rate_type,
            base_amount: formString(ctx, 'base_amount'),
            price: formString(ctx, 'price'),
            change_reason: formString(ctx, 'change_reason'),
            form_ref: formString(ctx, 'form_ref'),
            idempotency_key: formString(ctx, 'idempotency_key'),
          },
          streamInfo: {
            item: rate.item,
            market: rate.market,
            unit: rate.unit,
            quote: rate.quote,
            rateType: rate.rate_type === 'buy' ? 'خرید' : 'فروش',
          },
        });
      }
      throw e;
    }
  });

  post('/rates/:id/submit', (ctx) => {
    const user = requireUser(ctx);
    const versionId = formInt(ctx, 'version_id');
    if (!versionId) return redirect(`/rates/${ctx.params.id}`, { error: 'نسخه مشخص نیست.' });
    try {
      submitCashDraft(user, versionId, formString(ctx, 'form_ref'));
      return redirect('/approvals', { notice: 'پیش‌نویس برای تأیید ارسال شد.' });
    } catch (e) {
      return redirect(`/rates/${ctx.params.id}`, { error: (e as Error).message });
    }
  });

  // ---------- کارمزد حواله ----------
  get('/transfers/new', (ctx) => feeFormPage(ctx, null));
  post('/transfers/new', (ctx) => handleFeeSubmit(ctx, null));
  get('/transfers/fees/:id', (ctx) => feeFormPage(ctx, Number(ctx.params.id)));
  post('/transfers/fees/:id', (ctx) => handleFeeSubmit(ctx, Number(ctx.params.id)));
}

function feeFormPage(ctx: Ctx, routeId: number | null): Response {
  const user = requireUser(ctx);
  if (!can(user, 'transfer.submit') && !can(user, 'transfer.publish.direct')) {
    return redirect('/', { error: 'مجوز ثبت کارمزد حواله را ندارید.' });
  }
  let prefill: Record<string, string> = {};
  let routeInfo: { src: string; dst: string; feeType: string } | null = null;
  if (routeId) {
    const route = db()
      .query<
        { id: number; source_item_id: number; source_market_id: number; dest_item_id: number; dest_market_id: number; si: string; sm: string; di: string; dm: string; fee_type: string | null; fixed_amount: number | null; fee_currency_item_id: number | null; percent_bp: number | null },
        [number]
      >(
        `SELECT tr.*, si.name_fa AS si, sm.name_fa AS sm, di.name_fa AS di, dm.name_fa AS dm,
                v.fee_type, v.fixed_amount, v.fee_currency_item_id, v.percent_bp
         FROM transfer_route tr JOIN item si ON si.id = tr.source_item_id JOIN market sm ON sm.id = tr.source_market_id
         JOIN item di ON di.id = tr.dest_item_id JOIN market dm ON dm.id = tr.dest_market_id
         LEFT JOIN transfer_fee_version v ON v.id = tr.current_fee_version_id WHERE tr.id = ?`,
      )
      .get(routeId);
    if (!route) return redirect('/transfers', { error: 'مسیر پیدا نشد.' });
    prefill = {
      source_item_id: String(route.source_item_id),
      source_market_id: String(route.source_market_id),
      dest_item_id: String(route.dest_item_id),
      dest_market_id: String(route.dest_market_id),
      fee_type: route.fee_type ?? 'fixed',
      fixed_amount: route.fixed_amount ? formatMoney(route.fixed_amount) : '',
      fee_currency_item_id: route.fee_currency_item_id ? String(route.fee_currency_item_id) : '',
      percent: route.percent_bp !== null ? String(route.percent_bp / 100) : '',
    };
    routeInfo = { src: `${route.si} — ${route.sm}`, dst: `${route.di} — ${route.dm}`, feeType: route.fee_type ?? '' };
  }
  const formRef = crypto.randomUUID();
  const idemKey = crypto.randomUUID();
  recordTiming({ name: 'transfer_fee.form_opened', userId: user.id, ref: formRef });
  const directAllowed = can(user, 'transfer.publish.direct');
  const items = selectOptions(itemsList(), prefill.source_item_id, 'انتخاب…');
  const markets = selectOptions(marketsForUser(user), prefill.source_market_id, 'انتخاب…');
  const destMarkets = selectOptions(marketsForUser(user), prefill.dest_market_id, 'انتخاب…');
  const feeType = prefill.fee_type ?? 'fixed';
  const allowCross = config.allowCrossCurrencyTransferRoutes;

  return page(
    ctx,
    routeId ? 'اصلاح کارمزد حواله' : 'ثبت کارمزد حواله',
    `<form method="post" action="${routeId ? `/transfers/fees/${routeId}` : '/transfers/new'}" class="card">
      ${csrfInput(ctx)}
      <input type="hidden" name="form_ref" value="${esc(formRef)}">
      <input type="hidden" name="idempotency_key" value="${esc(idemKey)}">
      ${routeInfo ? `<div class="route-box"><h3>مسیر این کارمزد</h3><p class="small">مبدأ: ${esc(routeInfo.src)} ← مقصد: ${esc(routeInfo.dst)}</p>
        <input type="hidden" name="source_item_id" value="${esc(prefill.source_item_id)}">
        <input type="hidden" name="source_market_id" value="${esc(prefill.source_market_id)}">
        <input type="hidden" name="dest_item_id" value="${esc(prefill.dest_item_id)}">
        <input type="hidden" name="dest_market_id" value="${esc(prefill.dest_market_id)}">
      </div>` : `<div class="route-box">
        <h3>مبدأ (ارز و بازار)</h3>
        <div class="inline-fields">
          <div><label for="source_item_id">ارز مبدأ</label><select id="source_item_id" name="source_item_id" required>${items}</select></div>
          <div><label for="source_market_id">بازار مبدأ</label><select id="source_market_id" name="source_market_id" required>${markets}</select></div>
        </div>
        <h3>مقصد (ارز و بازار)</h3>
        <div class="inline-fields">
          <div><label for="dest_item_id">ارز مقصد</label><select id="dest_item_id" name="dest_item_id" required>${items}</select></div>
          <div><label for="dest_market_id">بازار مقصد</label><select id="dest_market_id" name="dest_market_id" required>${destMarkets}</select></div>
        </div>
        ${allowCross ? '' : '<p class="hint">در این نسخه مسیر با دو ارز متفاوت غیرفعال است (O-02)؛ ارز مبدأ و مقصد باید یکی باشد.</p>'}
      </div>`}
      <label for="fee_type">نوع کارمزد</label>
      <select id="fee_type" name="fee_type">
        <option value="fixed"${feeType === 'fixed' ? ' selected' : ''}>ثابت (مبلغ و ارز)</option>
        <option value="percent"${feeType === 'percent' ? ' selected' : ''}>درصدی (بر مبلغ ارسالی در مبدأ)</option>
      </select>
      <div class="inline-fields">
        <div><label for="fixed_amount">مبلغ کارمزد ثابت</label><input id="fixed_amount" name="fixed_amount" inputmode="decimal" value="${esc(prefill.fixed_amount ?? '')}"></div>
        <div><label for="fee_currency_item_id">ارز کارمزد ثابت</label><select id="fee_currency_item_id" name="fee_currency_item_id">${selectOptions(quoteItems(), prefill.fee_currency_item_id, 'انتخاب…')}</select></div>
      </div>
      <label for="percent">درصد کارمزد (مبنا: مبلغ ارسالی در مبدأ)</label>
      <input id="percent" name="percent" inputmode="decimal" value="${esc(prefill.percent ?? '')}">
      <p class="hint">فقط یکی از دو نوع کارمزد را پر کنید؛ در هر نسخه دقیقاً یک نوع معتبر پذیرفته می‌شود.</p>
      <label for="change_reason">دلیل تغییر (برای اصلاح نسخه منتشرشده الزامی)</label>
      <input id="change_reason" name="change_reason" value="">
      <div class="actions">
        <button class="btn" name="mode" value="${directAllowed ? 'direct' : 'submit'}" type="submit">${directAllowed ? 'ثبت و انتشار مستقیم' : 'ثبت و ارسال برای تأیید'}</button>
        <button class="btn ghost" name="mode" value="draft" type="submit">ذخیره پیش‌نویس</button>
      </div>
      ${directAllowed ? `<label for="direct_reason">دلیل انتشار مستقیم</label><input id="direct_reason" name="direct_reason">` : ''}
    </form>`,
  );
}

function handleFeeSubmit(ctx: Ctx, routeId: number | null): Response {
  const user = requireUser(ctx);
  const mode = formString(ctx, 'mode');
  const feeType: 'fixed' | 'percent' = formString(ctx, 'fee_type') === 'percent' ? 'percent' : 'fixed';
  const input = {
    sourceItemId: formInt(ctx, 'source_item_id') ?? 0,
    sourceMarketId: formInt(ctx, 'source_market_id') ?? 0,
    destItemId: formInt(ctx, 'dest_item_id') ?? 0,
    destMarketId: formInt(ctx, 'dest_market_id') ?? 0,
    feeType,
    fixedAmount: formString(ctx, 'fixed_amount'),
    feeCurrencyItemId: formInt(ctx, 'fee_currency_item_id'),
    percent: formString(ctx, 'percent'),
    changeReason: formString(ctx, 'change_reason'),
    idempotencyKey: formString(ctx, 'idempotency_key'),
    formRef: formString(ctx, 'form_ref'),
  };
  try {
    const result = saveFeeVersion(
      user,
      input,
      mode === 'direct' ? 'direct' : mode === 'draft' ? 'draft' : 'submit',
      { directReason: formString(ctx, 'direct_reason'), ip: ctx.ip },
    );
    if (mode === 'direct') return redirect(`/transfers/${result.routeId}`, { notice: 'کارمزد به‌صورت مستقیم منتشر شد.' });
    if (mode === 'draft') return redirect(`/transfers/${result.routeId}`, { notice: 'پیش‌نویس ذخیره شد.' });
    return redirect('/approvals', { notice: 'کارمزد حواله برای تأیید ارسال شد.' });
  } catch (e) {
    if (e instanceof WorkflowError) {
      const html = `<div class="flash flash-err">${esc(e.message)}</div>
        <div class="card"><p>فرم با مقادیر قبلی دوباره باز شد.</p>
        <a class="btn" href="${routeId ? `/transfers/fees/${routeId}` : '/transfers/new'}">بازگشت به فرم</a></div>`;
      const res = page(ctx, 'خطا در ثبت کارمزد', html);
      res.headers.set('content-type', 'text/html; charset=utf-8');
      return new Response(res.body, { status: 400, headers: res.headers });
    }
    throw e;
  }
}
