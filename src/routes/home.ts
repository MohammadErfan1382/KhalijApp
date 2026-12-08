import { get, type Ctx } from '../http';
import { db } from '../db';
import { can, permissionsOf, rolesOf } from '../rbac';
import { page, badge, esc, fmtDateTime } from '../ui';

export function registerHomeRoutes(): void {
  get('/', (ctx: Ctx) => {
    const user = ctx.user!;
    const perms = permissionsOf(user.id);
    const roles = rolesOf(user.id);
    const cards: string[] = [];
    const link = (href: string, title: string, desc: string) =>
      `<div class="card"><h2><a href="${href}">${esc(title)}</a></h2><p class="small muted">${esc(desc)}</p></div>`;
    if (can(user, 'cash.view.internal') || can(user, 'cash.view.external'))
      cards.push(link('/view', 'مشاهده نرخ نقدی', 'آخرین نرخ منتشرشده، جست‌وجو بر اساس قلم و بازار، وضعیت «بدون نرخ» و «قدیمی».'));
    if (can(user, 'transfer.view.internal') || can(user, 'transfer.view.external'))
      cards.push(link('/transfers', 'کارمزد حواله', 'مسیرهای جهت‌دار و کارمزد منتشرشده هر مسیر.'));
    if (can(user, 'cash.submit') || can(user, 'transfer.submit'))
      cards.push(link('/rates/new', 'ثبت نرخ با موبایل', 'فرم کوتاه ثبت نرخ نقدی و کارمزد حواله برای ارسال یا انتشار.'));
    if (can(user, 'cash.approve') || can(user, 'transfer.approve'))
      cards.push(link('/approvals', 'صف مشترک تأیید', 'بررسی، تأیید و انتشار یا برگشت پیشنهادها با دلیل.'));
    if (perms.has('admin.manage') || perms.has('user.manage') || perms.has('audit.view'))
      cards.push(link('/admin', 'مدیریت سامانه', 'اقلام، جغرافیا، بازارها، کاربران، نقش‌ها و سابقه حسابرسی.'));

    const pending = db()
      .query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM approval_request WHERE status = 'pending'`)
      .get()!.c;
    const publishedCash = db()
      .query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM cash_rate_version WHERE status = 'published'`)
      .get()!.c;
    const publishedFees = db()
      .query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM transfer_fee_version WHERE status = 'published'`)
      .get()!.c;
    const lastLogin = db()
      .query<{ at: string }, [number, string]>('SELECT at FROM audit_event WHERE actor_id = ? AND action = ? ORDER BY id DESC LIMIT 1')
      .get(user.id, 'auth.login');

    const roleBadges = roles.length
      ? roles.map((r) => badge(r.name_fa, 'info')).join(' ')
      : badge('بدون نقش', 'danger');

    return page(
      ctx,
      'خانه',
      `<div class="card">
        <p>کاربر: <b>${esc(user.full_name)}</b> ${roleBadges}</p>
        <p class="small muted">آخرین ورود: ${esc(fmtDateTime(lastLogin?.at ?? null))}</p>
      </div>
      <div class="stat-row">
        <div class="stat"><div class="label">پیشنهاد در انتظار تأیید</div><div class="value num">${pending}</div></div>
        <div class="stat"><div class="label">نرخ نقدی منتشرشده</div><div class="value num">${publishedCash}</div></div>
        <div class="stat"><div class="label">کارمزد منتشرشده</div><div class="value num">${publishedFees}</div></div>
      </div>
      <div class="grid-2">${cards.join('')}</div>`,
    );
  });
}
