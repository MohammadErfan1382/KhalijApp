import { db } from './db';
import type { UserRow } from './db';

/** کدهای مجوز پایه */
export const PERMISSION_DEFS: { code: string; name_fa: string; category: string }[] = [
  { code: 'cash.view.internal', name_fa: 'مشاهده نرخ نقدی داخلی', category: 'مشاهده' },
  { code: 'cash.view.external', name_fa: 'مشاهده نرخ نقدی بیرونی', category: 'مشاهده' },
  { code: 'transfer.view.internal', name_fa: 'مشاهده کارمزد حواله داخلی', category: 'مشاهده' },
  { code: 'transfer.view.external', name_fa: 'مشاهده کارمزد حواله بیرونی', category: 'مشاهده' },
  { code: 'cash.submit', name_fa: 'ثبت و ارسال نرخ نقدی', category: 'ثبت' },
  { code: 'transfer.submit', name_fa: 'ثبت و ارسال کارمزد حواله', category: 'ثبت' },
  { code: 'cash.approve', name_fa: 'تأیید نرخ نقدی', category: 'تأیید و انتشار' },
  { code: 'transfer.approve', name_fa: 'تأیید کارمزد حواله', category: 'تأیید و انتشار' },
  { code: 'cash.publish.direct', name_fa: 'انتشار مستقیم نرخ نقدی', category: 'تأیید و انتشار' },
  { code: 'transfer.publish.direct', name_fa: 'انتشار مستقیم کارمزد حواله', category: 'تأیید و انتشار' },
  { code: 'admin.manage', name_fa: 'مدیریت سامانه', category: 'مدیریت' },
  { code: 'user.manage', name_fa: 'مدیریت کاربران و مجوزها', category: 'مدیریت' },
  { code: 'audit.view', name_fa: 'مشاهده سابقه حسابرسی', category: 'مدیریت' },
];

export type RoleRow = { id: number; code: string; name_fa: string; scope_mode: 'all' | 'granted'; is_system: number };

export function rolesOf(userId: number): RoleRow[] {
  return db()
    .query<RoleRow, [number]>(
      `SELECT r.* FROM role r JOIN user_role ur ON ur.role_id = r.id WHERE ur.user_id = ? ORDER BY r.id`,
    )
    .all(userId);
}

export type PermissionOrigin = { code: string; effect: 'allow' | 'deny'; source: string };

/** مجوزهای مؤثر: اجتماع نقش‌ها، سپس override فردی. deny بر allow مقدم است (A-03). */
export function permissionOrigins(userId: number): PermissionOrigin[] {
  const out: PermissionOrigin[] = [];
  const roleRows = db()
    .query<{ code: string; role_code: string }, [number]>(
      `SELECT rp.permission_code AS code, r.code AS role_code FROM role_permission rp
       JOIN user_role ur ON ur.role_id = rp.role_id
       JOIN role r ON r.id = rp.role_id
       WHERE ur.user_id = ? ORDER BY r.code`,
    )
    .all(userId);
  for (const r of roleRows) out.push({ code: r.code, effect: 'allow', source: `نقش ${r.role_code}` });
  const overrides = db()
    .query<{ permission_code: string; effect: 'allow' | 'deny'; reason: string | null }, [number]>(
      'SELECT permission_code, effect, reason FROM user_permission WHERE user_id = ? ORDER BY effect',
    )
    .all(userId);
  for (const o of overrides) {
    // deny آخر اعمال می‌شود تا اولویت داشته باشد
    out.push({ code: o.permission_code, effect: o.effect, source: o.effect === 'deny' ? 'محدودیت فردی' : 'مجوز فردی' });
  }
  return out;
}

export function permissionsOf(userId: number): Set<string> {
  const denied = new Set<string>();
  const allowed = new Set<string>();
  for (const p of permissionOrigins(userId)) {
    if (p.effect === 'deny') denied.add(p.code);
    else allowed.add(p.code);
  }
  for (const d of denied) allowed.delete(d);
  return allowed;
}

export function can(user: UserRow | null, code: string): boolean {
  if (!user) return false;
  if (user.is_active !== 1 || user.status !== 'active') return false;
  return permissionsOf(user.id).has(code);
}

export function isAdminish(user: UserRow | null): boolean {
  return can(user, 'admin.manage');
}

export function hasAllScope(userId: number): boolean {
  return rolesOf(userId).some((r) => r.scope_mode === 'all');
}

export type ScopeType = 'market' | 'route';

export type ScopeDecision = {
  allowed: boolean;
  origin: string;
  reason?: string;
  explicitDeny?: boolean;
};

/**
 * بررسی دامنه داده با allow-list. نبودِ ردیف = دسترسی ندارد (D-09).
 * محدودیت صریح فردی (can_view = 0) بر نقش با دامنه کامل مقدم است.
 */
export function scopeDecision(user: UserRow, scopeType: ScopeType, scopeId: number, external: boolean): ScopeDecision {
  const row = db()
    .query<{ can_view: number; is_external: number }, [number, string, number]>(
      'SELECT can_view, is_external FROM user_scope WHERE user_id = ? AND scope_type = ? AND scope_id = ?',
    )
    .get(user.id, scopeType, scopeId);
  if (row && row.can_view === 0) {
    return { allowed: false, origin: 'محدودیت صریح فردی', explicitDeny: true, reason: 'محدودیت صریح فردی' };
  }
  const fullScopeRole = rolesOf(user.id).find((r) => r.scope_mode === 'all');
  if (row && row.can_view === 1) {
    if (external && row.is_external !== 1) {
      return { allowed: false, origin: 'دامنه فردی (بدون اجازه بیرونی)', reason: 'این مورد برای حساب شما بیرونی مجاز نشده است.' };
    }
    return { allowed: true, origin: external ? 'دامنه فردی بیرونی' : 'دامنه فردی' };
  }
  if (fullScopeRole) return { allowed: true, origin: `نقش ${fullScopeRole.code} (دامنه کامل)` };
  return { allowed: false, origin: 'بدون دامنه', reason: 'برای این مورد دسترسی تعریف نشده است.' };
}

export type CashRateRow = {
  id: number;
  item_id: number;
  market_id: number;
  unit_id: number;
  quote_item_id: number;
  rate_type: 'buy' | 'sell';
  external_visible: number;
  current_version_id: number | null;
  created_at: string;
};

export type RouteRow = {
  id: number;
  source_item_id: number;
  source_market_id: number;
  dest_item_id: number;
  dest_market_id: number;
  external_visible: number;
  current_fee_version_id: number | null;
};

export function externalOnly(user: UserRow): boolean {
  const p = permissionsOf(user.id);
  return !p.has('cash.view.internal') && !p.has('transfer.view.internal') && p.has('cash.view.external');
}

/** بررسی دسترسی به یک نرخ نقدی، با در نظر گرفتن پرچم مشاهده بیرونی داده و بازار */
export function canViewCashRate(user: UserRow, rate: CashRateRow, external: boolean): ScopeDecision {
  if (isAdminish(user)) return { allowed: true, origin: 'مدیر سامانه' };
  const perm = external ? 'cash.view.external' : 'cash.view.internal';
  if (!can(user, perm)) return { allowed: false, origin: 'بدون مجوز نقش', reason: 'مجوز مشاهده لازم را ندارید.' };
  const market = db()
    .query<{ external_visible: number }, [number]>('SELECT external_visible FROM market WHERE id = ?')
    .get(rate.market_id);
  if (external && (rate.external_visible !== 1 || market?.external_visible !== 1)) {
    return { allowed: false, origin: 'داده غیرعمومی', reason: 'این نرخ برای مشاهده بیرونی فعال نشده است.' };
  }
  return scopeDecision(user, 'market', rate.market_id, external);
}

export function canViewRoute(user: UserRow, route: RouteRow, external: boolean): ScopeDecision {
  if (isAdminish(user)) return { allowed: true, origin: 'مدیر سامانه' };
  const perm = external ? 'transfer.view.external' : 'transfer.view.internal';
  if (!can(user, perm)) return { allowed: false, origin: 'بدون مجوز نقش', reason: 'مجوز مشاهده لازم را ندارید.' };
  if (external && route.external_visible !== 1) {
    return { allowed: false, origin: 'داده غیرعمومی', reason: 'این مسیر برای مشاهده بیرونی فعال نشده است.' };
  }
  return scopeDecision(user, 'route', route.id, external);
}

/** فهرست بازارها/مسیرهای مجاز برای فیلتر سمت سرور */
export function allowedMarketIds(user: UserRow, external: boolean): number[] | 'all' {
  if (isAdminish(user)) return 'all';
  if (hasAllScope(user.id)) {
    const denied = db()
      .query<{ scope_id: number }, [number, string]>('SELECT scope_id FROM user_scope WHERE user_id = ? AND scope_type = ? AND can_view = 0')
      .all(user.id, 'market')
      .map((r) => r.scope_id);
    const all = db().query<{ id: number }, []>('SELECT id FROM market').all().map((r) => r.id);
    return all.filter((id) => !denied.includes(id));
  }
  const rows = db()
    .query<{ scope_id: number }, [number, string, number]>(
      'SELECT scope_id FROM user_scope WHERE user_id = ? AND scope_type = ? AND can_view = 1 AND (? = 0 OR is_external = 1)',
    )
    .all(user.id, 'market', external ? 1 : 0);
  return rows.map((r) => r.scope_id);
}

export function allowedRouteIds(user: UserRow, external: boolean): number[] | 'all' {
  if (isAdminish(user)) return 'all';
  if (hasAllScope(user.id)) {
    const denied = db()
      .query<{ scope_id: number }, [number, string]>('SELECT scope_id FROM user_scope WHERE user_id = ? AND scope_type = ? AND can_view = 0')
      .all(user.id, 'route')
      .map((r) => r.scope_id);
    const all = db().query<{ id: number }, []>('SELECT id FROM transfer_route').all().map((r) => r.id);
    return all.filter((id) => !denied.includes(id));
  }
  const rows = db()
    .query<{ scope_id: number }, [number, string, number]>(
      'SELECT scope_id FROM user_scope WHERE user_id = ? AND scope_type = ? AND can_view = 1 AND (? = 0 OR is_external = 1)',
    )
    .all(user.id, 'route', external ? 1 : 0);
  return rows.map((r) => r.scope_id);
}
