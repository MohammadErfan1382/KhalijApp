import { get, post, page, redirect, requireUser, formString, json } from '../http';
import { db } from '../db';
import { can, permissionOrigins } from '../rbac';
import { approveRequest, pendingApprovals, returnRequest, WorkflowError, feeBaseLabel } from '../workflow';
import { badge, csrfInput, esc, fmtAgo, fmtDateTime, moneyCell, percentCell } from '../ui';

export function registerApprovalRoutes(): void {
  get('/approvals', (ctx) => {
    const user = requireUser(ctx);
    if (!can(user, 'cash.approve') && !can(user, 'transfer.approve')) {
      return redirect('/', { error: 'مجوز بررسی صف تأیید را ندارید.' });
    }
    const queue = pendingApprovals();
    const rows = queue
      .map(
        (q) => `<tr>
          <td>${q.entity_kind === 'cash_rate' ? badge('نرخ نقدی', 'info') : badge('کارمزد حواله', 'info')}</td>
          <td>${esc(q.summary)}</td>
          <td>${esc(q.submitter)}</td>
          <td class="small">${esc(fmtDateTime(q.submitted_at))}<br><span class="muted">${esc(fmtAgo(q.submitted_at))}</span></td>
          <td><a class="btn small" href="/approvals/${q.id}">بررسی</a></td>
        </tr>`,
      )
      .join('');
    const decided = db()
      .query<{ id: number; entity_kind: string; status: string; decided_at: string; decision_reason: string | null; decider: string | null; version_number: number }, []>(
        `SELECT ar.id, ar.entity_kind, ar.status, ar.decided_at, ar.decision_reason, u.full_name AS decider, v.version_number
         FROM approval_request ar LEFT JOIN app_user u ON u.id = ar.decided_by
         LEFT JOIN cash_rate_version v ON ar.entity_kind = 'cash_rate' AND v.id = ar.version_id
         WHERE ar.status != 'pending' ORDER BY ar.decided_at DESC LIMIT 20`,
      )
      .all();
    const decidedRows = decided
      .map(
        (d) => `<tr>
          <td>${esc(d.entity_kind === 'cash_rate' ? 'نرخ نقدی' : 'کارمزد حواله')}</td>
          <td>${esc(d.decider ?? '—')}</td>
          <td>${d.status === 'approved' ? badge('تأیید و انتشار', 'ok') : d.status === 'returned' ? badge('برگشت برای اصلاح', 'danger') : badge('منقضی/جایگزین', 'muted')}</td>
          <td class="small">${esc(fmtDateTime(d.decided_at))}</td>
          <td class="small">${esc(d.decision_reason ?? '—')}</td>
        </tr>`,
      )
      .join('');
    return page(
      ctx,
      'صف مشترک تأیید',
      `<div class="card">
        <p class="hint">صف تأیید مشترک است و به شهر یا مسیر خاصی تخصیص داده نمی‌شود؛ همه مدیران تأییدکننده اختیار عملیاتی یکسان دارند (D-05).</p>
        <div class="table-wrap"><table>
          <thead><tr><th>نوع</th><th>مورد</th><th>ارسال‌کننده</th><th>زمان ارسال</th><th></th></tr></thead>
          <tbody>${rows || '<tr><td colspan="5" class="muted">صف تأیید خالی است.</td></tr>'}</tbody>
        </table></div>
      </div>
      <div class="card">
        <h2>تصمیم‌های اخیر</h2>
        <div class="table-wrap"><table>
          <thead><tr><th>نوع</th><th>تصمیم‌گیرنده</th><th>تصمیم</th><th>زمان</th><th>دلیل</th></tr></thead>
          <tbody>${decidedRows || '<tr><td colspan="5" class="muted">تصمیمی ثبت نشده.</td></tr>'}</tbody>
        </table></div>
      </div>`,
      true,
    );
  });

  get('/approvals/:id', (ctx) => {
    const user = requireUser(ctx);
    const id = Number(ctx.params.id);
    const req = db()
      .query<
        {
          id: number;
          entity_kind: 'cash_rate' | 'transfer_fee';
          entity_id: number;
          version_id: number;
          status: string;
          submitted_by: number;
          submitted_at: string;
          decision_reason: string | null;
          submitter: string;
          version_number: number;
          change_reason: string | null;
          supersedes_id: number | null;
        },
        [number]
      >(
        `SELECT ar.*, u.full_name AS submitter,
                COALESCE(cv.version_number, fv.version_number) AS version_number,
                COALESCE(cv.change_reason, fv.change_reason) AS change_reason,
                COALESCE(cv.supersedes_id, fv.supersedes_id) AS supersedes_id
         FROM approval_request ar
         JOIN app_user u ON u.id = ar.submitted_by
         LEFT JOIN cash_rate_version cv ON ar.entity_kind = 'cash_rate' AND cv.id = ar.version_id
         LEFT JOIN transfer_fee_version fv ON ar.entity_kind = 'transfer_fee' AND fv.id = ar.version_id
         WHERE ar.id = ?`,
      )
      .get(id);
    if (!req) return redirect('/approvals', { error: 'درخواست پیدا نشد.' });
    const perm = req.entity_kind === 'cash_rate' ? 'cash.approve' : 'transfer.approve';
    if (!can(user, perm)) return redirect('/', { error: 'مجوز بررسی این درخواست را ندارید.' });

    let detail = '';
    let currentPublished = '';
    if (req.entity_kind === 'cash_rate') {
      const v = db()
        .query<{ id: number; base_amount: number; price: number; item: string; market: string; unit: string; quote: string; rate_type: string; current_id: number | null; current_price: number | null; current_published_at: string | null }, [number]>(
          `SELECT v.id, v.base_amount, v.price, i.name_fa AS item, m.name_fa AS market, u.name_fa AS unit,
                  q.name_fa AS quote, r.rate_type, r.current_version_id AS current_id, cv.price AS current_price,
                  cv.published_at AS current_published_at
           FROM cash_rate_version v JOIN cash_rate r ON r.id = v.rate_id
           JOIN item i ON i.id = r.item_id JOIN market m ON m.id = r.market_id
           JOIN item_unit u ON u.id = r.unit_id JOIN item q ON q.id = r.quote_item_id
           LEFT JOIN cash_rate_version cv ON cv.id = r.current_version_id
           WHERE v.id = ?`,
        )
        .get(req.version_id);
      if (!v) return redirect('/approvals', { error: 'نسخه پیدا نشد.' });
      detail = `<p><b>${esc(v.item)}</b> در بازار <b>${esc(v.market)}</b> — ${v.rate_type === 'buy' ? 'خرید' : 'فروش'}</p>
        <p>مقدار پیشنهادی: ${esc(String(v.base_amount / 10_000))} ${esc(v.unit)} = ${moneyCell(v.price, v.quote)} ${esc(v.quote)}</p>`;
      currentPublished = v.current_id
        ? `<p class="small">نسخه جاری منتشرشده: ${moneyCell(v.current_price, v.quote)} ${esc(v.quote)} — ${esc(fmtDateTime(v.current_published_at))}</p>`
        : `<p class="small">${badge('بدون نرخ جاری', 'warn')} — این بازار نسخه منتشرشده ندارد.</p>`;
    } else {
      const v = db()
        .query<{ fee_type: string; fixed_amount: number | null; currency: string | null; percent_bp: number | null; si: string; sm: string; di: string; dm: string; current_type: string | null; current_fixed: number | null; current_percent: number | null; current_currency: string | null }, [number]>(
          `SELECT v.fee_type, v.fixed_amount, cur.name_fa AS currency, v.percent_bp,
                  si.name_fa AS si, sm.name_fa AS sm, di.name_fa AS di, dm.name_fa AS dm,
                  cv.fee_type AS current_type, cv.fixed_amount AS current_fixed,
                  cv.percent_bp AS current_percent, ccur.name_fa AS current_currency
           FROM transfer_fee_version v JOIN transfer_route tr ON tr.id = v.route_id
           JOIN item si ON si.id = tr.source_item_id JOIN market sm ON sm.id = tr.source_market_id
           JOIN item di ON di.id = tr.dest_item_id JOIN market dm ON dm.id = tr.dest_market_id
           LEFT JOIN item cur ON cur.id = v.fee_currency_item_id
           LEFT JOIN transfer_fee_version cv ON cv.id = tr.current_fee_version_id
           LEFT JOIN item ccur ON ccur.id = cv.fee_currency_item_id
           WHERE v.id = ?`,
        )
        .get(req.version_id);
      if (!v) return redirect('/approvals', { error: 'نسخه پیدا نشد.' });
      detail = `<p>مسیر: <b>${esc(v.si)} ${esc(v.sm)}</b> ← <b>${esc(v.di)} ${esc(v.dm)}</b></p>
        <p>کارمزد پیشنهادی: ${
          v.fee_type === 'fixed'
            ? `${moneyCell(v.fixed_amount, v.currency)} ${esc(v.currency ?? '')}`
            : `${percentCell(v.percent_bp)} از ${esc(feeBaseLabel())}`
        }</p>`;
      currentPublished = v.current_type
        ? `<p class="small">کارمزد جاری: ${
            v.current_type === 'fixed'
              ? `${moneyCell(v.current_fixed, v.current_currency)} ${esc(v.current_currency ?? '')}`
              : `${percentCell(v.current_percent)} از ${esc(feeBaseLabel())}`
          }</p>`
        : `<p class="small">${badge('بدون کارمزد جاری', 'warn')}</p>`;
    }

    const idem = crypto.randomUUID();
    const pending = req.status === 'pending';
    const isSubmitter = req.submitted_by === user.id;
    const origins = permissionOrigins(user.id).filter((p) => p.code === perm);
    return page(
      ctx,
      `بررسی پیشنهاد #${req.id}`,
      `<div class="card">
        <p>${badge(req.status === 'pending' ? 'در انتظار تأیید' : req.status === 'approved' ? 'تأییدشده' : req.status === 'returned' ? 'برگشت‌خورده' : 'منقضی', req.status === 'pending' ? 'warn' : 'muted')}
           نسخه ${req.version_number}</p>
        ${detail}
        ${currentPublished}
        <p class="small">ارسال‌کننده: ${esc(req.submitter)} — ${esc(fmtDateTime(req.submitted_at))}</p>
        <p class="small">دلیل/توضیح ثبت: ${esc(req.change_reason ?? '—')}</p>
        ${req.supersedes_id ? `<p class="small muted">این نسخه جایگزین نسخه #${req.supersedes_id} است (پیوند نسخه قبلی).</p>` : ''}
        <p class="small muted">مجوز شما: ${origins.map((o) => esc(o.source)).join('، ') || '—'}</p>
      </div>
      ${
        pending
          ? `<div class="grid-2">
              <form method="post" action="/approvals/${req.id}/approve" class="card">
                ${csrfInput(ctx)}
                <input type="hidden" name="idempotency_key" value="${esc(idem)}">
                <h2>تأیید و انتشار</h2>
                ${isSubmitter ? '<div class="flash flash-err">شما ارسال‌کننده این پیشنهاد هستید؛ جدایی ارسال‌کننده و تأییدکننده اعمال می‌شود (A-05).</div>' : ''}
                <label for="note">یادداشت (اختیاری)</label>
                <input id="note" name="reason">
                <button class="btn" type="submit">تأیید و انتشار</button>
              </form>
              <form method="post" action="/approvals/${req.id}/return" class="card">
                ${csrfInput(ctx)}
                <h2>برگشت برای اصلاح</h2>
                <label for="reason">دلیل برگشت (الزامی)</label>
                <textarea id="reason" name="reason" required></textarea>
                <button class="btn danger" type="submit">برگشت با دلیل</button>
              </form>
            </div>`
          : `<div class="card"><a class="btn ghost" href="/approvals">بازگشت به صف</a></div>`
      }`,
    );
  });

  post('/approvals/:id/approve', (ctx) => {
    const user = requireUser(ctx);
    const id = Number(ctx.params.id);
    try {
      const result = approveRequest(user, id, {
        idempotencyKey: formString(ctx, 'idempotency_key'),
        reason: formString(ctx, 'reason'),
        ip: ctx.ip,
      });
      return redirect('/approvals', {
        notice: result.replayed ? 'این پیشنهاد قبلاً تأیید و منتشر شده بود؛ نسخه تکراری ساخته نشد.' : 'پیشنهاد تأیید و منتشر شد.',
      });
    } catch (e) {
      if (e instanceof WorkflowError) {
        return redirect(`/approvals${e.code === 'separation' ? '/' + id : ''}`, { error: e.message });
      }
      throw e;
    }
  });

  post('/approvals/:id/return', (ctx) => {
    const user = requireUser(ctx);
    const id = Number(ctx.params.id);
    try {
      returnRequest(user, id, formString(ctx, 'reason'), { ip: ctx.ip });
      return redirect('/approvals', { notice: 'پیشنهاد با دلیل برگشت داده شد.' });
    } catch (e) {
      if (e instanceof WorkflowError) return redirect(`/approvals/${id}`, { error: e.message });
      throw e;
    }
  });

  // پیوند کوتاه برای سنجش زمان انتظار صف
  get('/approvals/queue/status', (ctx) => {
    requireUser(ctx);
    const pending = db().query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM approval_request WHERE status='pending'`).get()!.c;
    return json({ pending, at: new Date().toISOString() });
  });
}
