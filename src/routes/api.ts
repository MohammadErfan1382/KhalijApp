import { get, json, requireUser, HttpError, type Ctx } from '../http';
import { db } from '../db';
import { allowedMarketIds, allowedRouteIds, can, canViewCashRate, canViewRoute, externalOnly, permissionsOf, rolesOf } from '../rbac';
import { audit } from '../audit';
import { cashListFor, isStale, loadCashStream, loadTransferRoute } from './view';
import { findRouteByEnds } from '../workflow';
import { decimalValue, formatBp } from '../money';

function audience(ctx: Ctx): { user: import('../db').UserRow; external: boolean } {
  const user = requireUser(ctx);
  return { user, external: externalOnly(user) };
}

function priceOut(value: number | null): number | null {
  return value === null ? null : decimalValue(value);
}

type CashVersionPoint = {
  version_number: number;
  base_amount: number;
  price: number;
  published_at: string;
  publish_method: string | null;
  change_reason: string | null;
};

/** فقط نسخه‌های منتشرشده (و جایگزین‌شده‌های منتشرشده) منبع تاریخچه و نمودار‌اند (D-04) */
function publishedCashVersions(rateId: number): CashVersionPoint[] {
  return db()
    .query<CashVersionPoint, [number]>(
      `SELECT version_number, base_amount, price, published_at, publish_method, change_reason
       FROM cash_rate_version WHERE rate_id = ? AND status IN ('published','superseded') AND published_at IS NOT NULL
       ORDER BY published_at`,
    )
    .all(rateId);
}

export function registerApiRoutes(): void {
  get(
    '/api/me',
    (ctx) => {
      const user = requireUser(ctx);
      const external = externalOnly(user);
      return json({
        user: { id: user.id, name: user.full_name, username: user.username },
        roles: rolesOf(user.id).map((r) => r.code),
        permissions: Array.from(permissionsOf(user.id)).sort(),
        audience: external ? 'external' : 'internal',
        markets: allowedMarketIds(user, external),
        routes: allowedRouteIds(user, external),
      });
    },
    { json: true },
  );

  get(
    '/api/cash-rates',
    (ctx) => {
      const { user, external } = audience(ctx);
      const perm = external ? 'cash.view.external' : 'cash.view.internal';
      if (!can(user, perm)) throw new HttpError(403, 'مجوز مشاهده نرخ نقدی را ندارید.');
      const rows = cashListFor(user, {
        external,
        itemId: ctx.qint('item'),
        marketId: ctx.qint('market'),
        q: ctx.query('q'),
      });
      return json({
        audience: external ? 'external' : 'internal',
        count: rows.length,
        items: rows.map((r) => ({
          id: r.id,
          item: r.item,
          market: r.market,
          rate_type: r.rate_type,
          base_amount: r.base_amount === null ? null : decimalValue(r.base_amount),
          unit: r.unit,
          quote_item: r.quote,
          price: priceOut(r.price),
          published_at: r.published_at,
          version: r.version_number,
          status: r.current_version_id === null ? 'no_rate' : isStale(r.published_at) ? 'stale' : 'current',
        })),
      });
    },
    { json: true },
  );

  get(
    '/api/cash-rates/:id',
    (ctx) => {
      const { user, external } = audience(ctx);
      const id = ctx.qint('id') ?? Number(ctx.params.id);
      const stream = loadCashStream(id);
      if (!stream) throw new HttpError(404, 'نرخ پیدا نشد.');
      const decision = canViewCashRate(user, stream, external);
      if (!decision.allowed) {
        audit({ actorId: user.id, action: 'access.denied', entityKind: 'cash_rate', entityId: id, method: 'api', reason: decision.reason ?? decision.origin, ip: ctx.ip });
        throw new HttpError(403, decision.reason ?? 'دسترسی ندارید.');
      }
      const versions = publishedCashVersions(id);
      const current = versions.length ? versions[versions.length - 1] : null;
      return json({
        id: stream.id,
        item: stream.item,
        market: stream.market,
        unit: stream.unit,
        quote_item: stream.quote,
        rate_type: stream.rate_type,
        access_origin: decision.origin,
        current: current
          ? {
              base_amount: decimalValue(current.base_amount),
              price: priceOut(current.price),
              published_at: current.published_at,
              version: current.version_number,
              status: isStale(current.published_at) ? 'stale' : 'current',
            }
          : null,
        history: versions.map((v) => ({
          version: v.version_number,
          base_amount: decimalValue(v.base_amount),
          price: priceOut(v.price),
          published_at: v.published_at,
          method: v.publish_method,
          reason: v.change_reason,
        })),
      });
    },
    { json: true },
  );

  get(
    '/api/cash-rates/:id/history',
    (ctx) => {
      const { user, external } = audience(ctx);
      const id = Number(ctx.params.id);
      const stream = loadCashStream(id);
      if (!stream) throw new HttpError(404, 'نرخ پیدا نشد.');
      const decision = canViewCashRate(user, stream, external);
      if (!decision.allowed) {
        audit({ actorId: user.id, action: 'access.denied', entityKind: 'cash_rate', entityId: id, method: 'api', reason: decision.reason ?? decision.origin, ip: ctx.ip });
        throw new HttpError(403, decision.reason ?? 'دسترسی ندارید.');
      }
      const versions = publishedCashVersions(id);
      return json({
        id: stream.id,
        item: stream.item,
        market: stream.market,
        unit: stream.unit,
        quote_item: stream.quote,
        access_origin: decision.origin,
        points: versions.map((v) => ({
          version: v.version_number,
          value: decimalValue(v.price) / (v.base_amount / 10_000),
          base_amount: decimalValue(v.base_amount),
          published_at: v.published_at,
          method: v.publish_method,
          reason: v.change_reason,
        })),
      });
    },
    { json: true },
  );

  get(
    '/api/transfer-routes',
    (ctx) => {
      const { user, external } = audience(ctx);
      const perm = external ? 'transfer.view.external' : 'transfer.view.internal';
      if (!can(user, perm)) throw new HttpError(403, 'مجوز مشاهده حواله را ندارید.');
      const allowed = allowedRouteIds(user, external);
      if (allowed !== 'all' && allowed.length === 0) return json({ audience: external ? 'external' : 'internal', count: 0, items: [] });
      const where: string[] = [];
      const params: (string | number)[] = [];
      if (allowed !== 'all') {
        where.push(`tr.id IN (${allowed.map(() => '?').join(',')})`);
        params.push(...allowed);
      }
      if (external) where.push('tr.external_visible = 1');
      const rows = db()
        .query<{ id: number; si: string; sm: string; di: string; dm: string; fee_type: string | null; fixed_amount: number | null; currency: string | null; percent_bp: number | null; published_at: string | null; version_number: number | null }, (string | number)[]>(
          `SELECT tr.id, si.name_fa AS si, sm.name_fa AS sm, di.name_fa AS di, dm.name_fa AS dm,
                  v.fee_type, v.fixed_amount, cur.name_fa AS currency, v.percent_bp, v.published_at, v.version_number
           FROM transfer_route tr JOIN item si ON si.id=tr.source_item_id JOIN market sm ON sm.id=tr.source_market_id
           JOIN item di ON di.id=tr.dest_item_id JOIN market dm ON dm.id=tr.dest_market_id
           LEFT JOIN transfer_fee_version v ON v.id=tr.current_fee_version_id
           LEFT JOIN item cur ON cur.id=v.fee_currency_item_id
           ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY tr.id`,
        )
        .all(...params);
      return json({
        audience: external ? 'external' : 'internal',
        count: rows.length,
        items: rows.map((r) => ({
          id: r.id,
          source: { item: r.si, market: r.sm },
          destination: { item: r.di, market: r.dm },
          fee: r.fee_type === null
            ? null
            : r.fee_type === 'fixed'
              ? { type: 'fixed', amount: priceOut(r.fixed_amount), currency: r.currency }
              : { type: 'percent', percent: r.percent_bp === null ? null : Number(formatBp(r.percent_bp).replace('٪', '')), base: 'source_send_amount' },
          published_at: r.published_at,
          version: r.version_number,
          status: r.published_at ? (isStale(r.published_at) ? 'stale' : 'current') : 'no_fee',
        })),
      });
    },
    { json: true },
  );

  get(
    '/api/transfer-routes/:id',
    (ctx) => {
      const { user, external } = audience(ctx);
      const id = Number(ctx.params.id);
      const route = loadTransferRoute(id);
      if (!route) throw new HttpError(404, 'مسیر پیدا نشد.');
      const decision = canViewRoute(user, route, external);
      if (!decision.allowed) {
        audit({ actorId: user.id, action: 'access.denied', entityKind: 'transfer_route', entityId: id, method: 'api', reason: decision.reason ?? decision.origin, ip: ctx.ip });
        throw new HttpError(403, decision.reason ?? 'دسترسی ندارید.');
      }
      const versions = db()
        .query<{ version_number: number; fee_type: string; fixed_amount: number | null; currency: string | null; percent_bp: number | null; published_at: string; publish_method: string | null; change_reason: string | null }, [number]>(
          `SELECT v.version_number, v.fee_type, v.fixed_amount, cur.name_fa AS currency, v.percent_bp, v.published_at, v.publish_method, v.change_reason
           FROM transfer_fee_version v LEFT JOIN item cur ON cur.id=v.fee_currency_item_id
           WHERE v.route_id = ? AND v.status IN ('published','superseded') AND v.published_at IS NOT NULL ORDER BY v.published_at`,
        )
        .all(id);
      const reverse = findRouteByEnds({
        sourceItemId: route.dest_item_id,
        sourceMarketId: route.dest_market_id,
        destItemId: route.source_item_id,
        destMarketId: route.source_market_id,
      });
      const current = versions.length ? versions[versions.length - 1] : null;
      return json({
        id: route.id,
        source: { item: route.si, market: route.sm },
        destination: { item: route.di, market: route.dm },
        reverse_route_id: reverse?.id ?? null,
        access_origin: decision.origin,
        current: current
          ? {
              type: current.fee_type,
              ...(current.fee_type === 'fixed'
                ? { amount: priceOut(current.fixed_amount), currency: current.currency }
                : { percent: current.percent_bp === null ? null : current.percent_bp / 100, base: 'source_send_amount' }),
              published_at: current.published_at,
              version: current.version_number,
            }
          : null,
        history: versions.map((v) => ({
          version: v.version_number,
          type: v.fee_type,
          ...(v.fee_type === 'fixed' ? { amount: priceOut(v.fixed_amount), currency: v.currency } : { percent: (v.percent_bp ?? 0) / 100 }),
          published_at: v.published_at,
          method: v.publish_method,
          reason: v.change_reason,
        })),
        note: 'قیمت تبدیل و مبلغ دریافتی مقصد در این خروجی ارائه نمی‌شود (D-03).',
      });
    },
    { json: true },
  );
}

export function registerHealthRoute(register: typeof get): void {
  register('/health', () => json({ ok: true, at: new Date().toISOString() }), { public: true, json: true });
}
