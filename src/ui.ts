import type { Ctx } from './http';
import type { UserRow } from './db';
import { can } from './rbac';
import { formatBp, formatMoney, rialTomanNote } from './money';

export function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat('fa-IR', {
      dateStyle: 'short',
      timeStyle: 'short',
      timeZone: 'Asia/Tehran',
    }).format(d);
  } catch {
    return iso.replace('T', ' ').slice(0, 16);
  }
}

export function fmtAgo(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return '—';
  const m = Math.floor(ms / 60000);
  if (m < 1) return 'همین حالا';
  if (m < 60) return `${m} دقیقه پیش`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} ساعت پیش`;
  return `${Math.floor(h / 24)} روز پیش`;
}

export function badge(text: string, tone: 'ok' | 'warn' | 'danger' | 'muted' | 'info' = 'muted'): string {
  return `<span class="badge badge-${tone}">${esc(text)}</span>`;
}

export function csrfInput(ctx: Ctx): string {
  return `<input type="hidden" name="_csrf" value="${esc(ctx.csrf)}">`;
}

export function selectOptions(
  items: { id: number | string; label: string }[],
  selected?: number | string | null,
  placeholder?: string,
): string {
  const opts = items
    .map(
      (i) =>
        `<option value="${esc(i.id)}"${String(i.id) === String(selected ?? '') ? ' selected' : ''}>${esc(i.label)}</option>`,
    )
    .join('');
  return `${placeholder ? `<option value="">${esc(placeholder)}</option>` : ''}${opts}`;
}

export function moneyCell(amount: number | null, quoteCode?: string | null): string {
  if (amount === null) return '—';
  const note = quoteCode ? rialTomanNote(quoteCode, amount) : null;
  return `<span class="num">${esc(formatMoney(amount))}</span>${
    note ? ` <span class="muted small">(${esc(note)})</span>` : ''
  }`;
}

function nav(ctx: Ctx): string {
  const u = ctx.user;
  if (!u) return '';
  const items: string[] = [];
  items.push('<a href="/">خانه</a>');
  if (can(u, 'cash.view.internal') || can(u, 'cash.view.external')) items.push('<a href="/view">نرخ‌ها</a>');
  if (can(u, 'transfer.view.internal') || can(u, 'transfer.view.external')) items.push('<a href="/transfers">حواله</a>');
  if (can(u, 'cash.submit') || can(u, 'transfer.submit')) items.push('<a href="/rates/new">ثبت نرخ</a>');
  if (can(u, 'cash.approve') || can(u, 'transfer.approve')) items.push('<a href="/approvals">صف تأیید</a>');
  if (can(u, 'admin.manage') || can(u, 'user.manage') || can(u, 'audit.view')) items.push('<a href="/admin">مدیریت</a>');
  return `<nav class="nav">${items.join('')}</nav>`;
}

export type LayoutOpts = { title: string; body: string; wide?: boolean };

export function layout(ctx: Ctx, opts: LayoutOpts): string {
  const notice = ctx.query('notice');
  const error = ctx.query('error');
  const flash = `${notice ? `<div class="flash flash-ok">${esc(notice)}</div>` : ''}${
    error ? `<div class="flash flash-err">${esc(error)}</div>` : ''
  }`;
  const userBox = ctx.user
    ? `<div class="userbox"><span>${esc(ctx.user.full_name)}</span>
        ${ctx.csrf ? `<form method="post" action="/logout" class="inline">${csrfInput(ctx)}<button class="link" type="submit">خروج</button></form>` : ''}</div>`
    : '';
  return `<!doctype html>
<html lang="fa" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(opts.title)} — پلتفرم نرخ صرافی</title>
<link rel="stylesheet" href="/static/app.css">
</head>
<body>
<header class="topbar">
  <div class="brand"><a href="/">صرافی خلیج</a></div>
  ${nav(ctx)}
  ${userBox}
</header>
<main class="${opts.wide ? 'wide' : ''}">
${flash}
<h1>${esc(opts.title)}</h1>
${opts.body}
</main>
<footer class="footer">پلتفرم مدیریت و نمایش نرخ صرافی — نسخه MVP</footer>
</body>
</html>`;
}

export function page(ctx: Ctx, title: string, body: string, wide = false): Response {
  return new Response(layout(ctx, { title, body, wide }), {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

export function renderErrorPage(user: UserRow | null, title: string, message: string, backTo = '/', csrf = ''): string {
  const ctxLike = { user, csrf, query: () => '' } as unknown as Ctx;
  return layout(ctxLike, {
    title,
    body: `<div class="card error-card"><p>${esc(message)}</p>
      <p><a class="btn" href="${esc(backTo)}">بازگشت</a> <a class="btn ghost" href="/">خانه</a></p></div>`,
  });
}

// ---------- نمودار (فقط با نسخه‌های منتشرشده و مجاز) ----------
export type ChartSeries = { label: string; color: string; points: { t: string; v: number }[] };

export function lineChart(series: ChartSeries[], opts: { title?: string; unit?: string; valueFormat?: (v: number) => string } = {}): string {
  const all = series.flatMap((s) => s.points);
  if (all.length === 0) return `<p class="muted">داده منتشرشده‌ای برای نمودار وجود ندارد.</p>`;
  const W = 680;
  const H = 240;
  const padL = 64;
  const padR = 16;
  const padT = 18;
  const padB = 34;
  const times = all.map((p) => new Date(p.t).getTime());
  const values = all.map((p) => p.v);
  const minT = Math.min(...times);
  const maxT = Math.max(...times);
  const minV = Math.min(...values);
  const maxV = Math.max(...values);
  const spanT = maxT - minT || 1;
  const spanV = maxV - minV || Math.max(1, maxV * 0.1);
  const lo = Math.max(0, minV - spanV * 0.1);
  const hi = maxV + spanV * 0.1;
  const x = (t: number) => padL + ((t - minT) / spanT) * (W - padL - padR);
  const y = (v: number) => padT + (1 - (v - lo) / (hi - lo)) * (H - padT - padB);
  const fmt = opts.valueFormat ?? ((v: number) => formatMoney(v));
  const grid = [0, 0.25, 0.5, 0.75, 1]
    .map((f) => {
      const v = lo + (hi - lo) * f;
      const yy = y(v);
      return `<line x1="${padL}" y1="${yy.toFixed(1)}" x2="${W - padR}" y2="${yy.toFixed(1)}" class="grid"/>
        <text x="${padL - 6}" y="${(yy + 4).toFixed(1)}" class="axis" text-anchor="end">${esc(fmt(v))}</text>`;
    })
    .join('');
  const paths = series
    .map((s) => {
      const pts = [...s.points].sort((a, b) => new Date(a.t).getTime() - new Date(b.t).getTime());
      if (pts.length === 0) return '';
      const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(new Date(p.t).getTime()).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ');
      const dots = pts
        .map((p) => `<circle cx="${x(new Date(p.t).getTime()).toFixed(1)}" cy="${y(p.v).toFixed(1)}" r="2.6" fill="${s.color}"/>`)
        .join('');
      return `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2"/>${dots}`;
    })
    .join('');
  const labels = [minT, minT + spanT / 2, maxT]
    .map((t, i) => {
      const anchor = i === 0 ? 'start' : i === 2 ? 'end' : 'middle';
      return `<text x="${x(t).toFixed(1)}" y="${H - 10}" class="axis" text-anchor="${anchor}">${esc(
        fmtDateTime(new Date(t).toISOString()),
      )}</text>`;
    })
    .join('');
  const legend = series
    .map((s) => `<span class="legend-item"><span class="swatch" style="background:${s.color}"></span>${esc(s.label)}</span>`)
    .join('');
  return `<figure class="chart">
    ${opts.title ? `<figcaption>${esc(opts.title)}</figcaption>` : ''}
    <div class="legend">${legend}</div>
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(opts.title ?? 'نمودار نرخ')}">
      ${grid}${paths}${labels}
    </svg>
    ${opts.unit ? `<div class="muted small">واحد: ${esc(opts.unit)}</div>` : ''}
  </figure>`;
}

export function percentCell(bp: number | null): string {
  return bp === null ? '—' : `<span class="num">${esc(formatBp(bp))}</span>`;
}
