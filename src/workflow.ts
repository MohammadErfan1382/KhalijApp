import { db, now, txn, setting } from './db';
import type { UserRow } from './db';
import { can, isAdminish, scopeDecision } from './rbac';
import { audit } from './audit';
import { recordTiming } from './metrics';
import { config } from './config';
import { MoneyError, parseMoney, parsePercentBp } from './money';

export class WorkflowError extends Error {
  code: string;
  detail?: unknown;
  constructor(code: string, message: string, detail?: unknown) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

// ---------- انواع ----------
export type CashVersionRow = {
  id: number;
  rate_id: number;
  version_number: number;
  base_amount: number;
  price: number;
  status: 'draft' | 'pending' | 'published' | 'returned' | 'superseded' | 'rejected';
  supersedes_id: number | null;
  change_reason: string | null;
  created_by: number;
  created_at: string;
  submitted_by: number | null;
  submitted_at: string | null;
  approved_at: string | null;
  published_by: number | null;
  published_at: string | null;
  publish_method: 'normal' | 'direct' | null;
  direct_reason: string | null;
};

export type FeeVersionRow = {
  id: number;
  route_id: number;
  version_number: number;
  fee_type: 'fixed' | 'percent';
  fixed_amount: number | null;
  fee_currency_item_id: number | null;
  percent_bp: number | null;
  percent_base: string | null;
  status: 'draft' | 'pending' | 'published' | 'returned' | 'superseded' | 'rejected';
  supersedes_id: number | null;
  change_reason: string | null;
  created_by: number;
  created_at: string;
  submitted_by: number | null;
  submitted_at: string | null;
  approved_at: string | null;
  published_by: number | null;
  published_at: string | null;
  publish_method: 'normal' | 'direct' | null;
  direct_reason: string | null;
};

export type ApprovalRow = {
  id: number;
  entity_kind: 'cash_rate' | 'transfer_fee';
  entity_id: number;
  version_id: number;
  submitted_by: number;
  submitted_at: string;
  status: 'pending' | 'approved' | 'returned' | 'superseded';
  decided_by: number | null;
  decided_at: string | null;
  decision_reason: string | null;
};

// ---------- کمکی‌ها ----------
function requireActiveItem(id: number, label: string): { id: number; kind: string; code: string; name_fa: string; supports_buy_sell: number } {
  const row = db()
    .query<{ id: number; kind: string; code: string; name_fa: string; active: number; supports_buy_sell: number }, [number]>(
      'SELECT id, kind, code, name_fa, active, supports_buy_sell FROM item WHERE id = ?',
    )
    .get(id);
  if (!row) throw new WorkflowError('invalid', `${label} نامعتبر است.`);
  if (row.active !== 1) throw new WorkflowError('invalid', `${label} غیرفعال است.`);
  return row;
}

function requireActiveMarket(id: number) {
  const row = db()
    .query<{ id: number; name_fa: string; active: number; geo_level: string }, [number]>(
      'SELECT id, name_fa, active, geo_level FROM market WHERE id = ?',
    )
    .get(id);
  if (!row) throw new WorkflowError('invalid', 'بازار نامعتبر است.');
  if (row.active !== 1) throw new WorkflowError('invalid', 'بازار غیرفعال است.');
  return row;
}

function requireReason(reason: string | undefined | null, label = 'دلیل'): string {
  const r = (reason ?? '').trim();
  if (r.length < 3) throw new WorkflowError('reason', `${label} الزامی است (حداقل ۳ نویسه).`);
  return r;
}

function idemGet<T>(key: string | null | undefined): T | null {
  if (!key) return null;
  const row = db().query<{ result: string }, [string]>('SELECT result FROM idempotency WHERE key = ?').get(key);
  return row ? (JSON.parse(row.result) as T) : null;
}

function idemPut(key: string | null | undefined, kind: string, value: unknown): void {
  if (!key) return;
  db().run('INSERT INTO idempotency (key, kind, result, created_at) VALUES (?, ?, ?, ?)', [
    key,
    kind,
    JSON.stringify(value),
    now(),
  ]);
}

function assertNoPendingIndexError(err: unknown): never {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes('UNIQUE constraint failed')) {
    throw new WorkflowError('pending_exists', 'برای این نرخ یک پیشنهاد باز در انتظار تأیید وجود دارد.');
  }
  if (err instanceof WorkflowError) throw err;
  if (err instanceof MoneyError) throw new WorkflowError('invalid', err.message);
  throw err;
}

// ---------- نرخ نقدی ----------
export function findCashStream(input: {
  itemId: number;
  marketId: number;
  unitId: number;
  quoteItemId: number;
  rateType: 'buy' | 'sell';
}) {
  return db()
    .query<{ id: number; current_version_id: number | null }, [number, number, number, number, string]>(
      `SELECT id, current_version_id FROM cash_rate
       WHERE item_id=? AND market_id=? AND unit_id=? AND quote_item_id=? AND rate_type=?`,
    )
    .get(input.itemId, input.marketId, input.unitId, input.quoteItemId, input.rateType);
}

export type CashInput = {
  itemId: number;
  marketId: number;
  unitId: number;
  quoteItemId: number;
  rateType: 'buy' | 'sell';
  baseAmount: string | number;
  price: string | number;
  changeReason?: string | null;
  formRef?: string | null;
  idempotencyKey?: string | null;
};

type SaveResult = { rateId: number; versionId: number; status: string; versionNumber: number; replayed?: boolean };

function validateCashInput(input: CashInput) {
  const item = requireActiveItem(input.itemId, 'قلم');
  const quote = requireActiveItem(input.quoteItemId, 'ارز مظنه');
  if (quote.kind !== 'fiat') throw new WorkflowError('invalid', 'ارز مظنه باید از نوع ارز فیات باشد.');
  if (quote.id === item.id && quote.kind === 'fiat') throw new WorkflowError('invalid', 'قلم و ارز مظنه نمی‌توانند یکی باشند.');
  requireActiveMarket(input.marketId);
  if (!['buy', 'sell'].includes(input.rateType)) throw new WorkflowError('invalid', 'نوع نرخ نامعتبر است.');
  if (input.rateType === 'sell' && item.supports_buy_sell !== 1) {
    throw new WorkflowError('invalid', 'برای این قلم نوع «فروش» فعال نیست (O-01).');
  }
  const unit = db()
    .query<{ id: number; active: number }, [number, number]>('SELECT id, active FROM item_unit WHERE id = ? AND item_id = ?')
    .get(input.unitId, input.itemId);
  if (!unit) throw new WorkflowError('invalid', 'واحد قیمت‌گذاری به این قلم تعلق ندارد.');
  if (unit.active !== 1) throw new WorkflowError('invalid', 'واحد قیمت‌گذاری غیرفعال است.');
  let baseAmount: number;
  let price: number;
  try {
    baseAmount = parseMoney(input.baseAmount, 'مقدار پایه');
    price = parseMoney(input.price, 'مبلغ نرخ');
  } catch (e) {
    throw new WorkflowError('invalid', e instanceof Error ? e.message : 'مقدار نامعتبر');
  }
  return { item, quote, baseAmount, price };
}

/** ذخیره نسخه نرخ نقدی: draft | submit | direct */
export function saveCashVersion(
  user: UserRow,
  input: CashInput,
  mode: 'draft' | 'submit' | 'direct',
  opts: { directReason?: string | null; ip?: string | null } = {},
): SaveResult {
  if (mode === 'direct') {
    if (!can(user, 'cash.publish.direct')) throw new WorkflowError('forbidden', 'مجوز انتشار مستقیم نرخ نقدی را ندارید.');
    requireReason(opts.directReason, 'دلیل انتشار مستقیم');
  } else if (!can(user, 'cash.submit')) {
    throw new WorkflowError('forbidden', 'مجوز ثبت و ارسال نرخ نقدی را ندارید.');
  }

  const replay = idemGet<SaveResult>(input.idempotencyKey);
  if (replay) return { ...replay, replayed: true };

  const { item, baseAmount, price } = validateCashInput(input);
  if (mode !== 'direct') {
    const scope = scopeDecision(user, 'market', input.marketId, false);
    if (!scope.allowed) {
      audit({
        actorId: user.id,
        action: 'access.denied',
        entityKind: 'market',
        entityId: input.marketId,
        method: 'form',
        reason: scope.reason ?? scope.origin,
        ip: opts.ip ?? null,
      });
      throw new WorkflowError('forbidden', `اجازه ثبت در این بازار را ندارید (${scope.origin}).`);
    }
  }

  const changeReason = (input.changeReason ?? '').trim() || null;

  try {
    return txn(() => {
      // تکرار درخواست پس از قطع اینترنت: اگر کلید تکرار در همین تراکنش ثبت شده باشد، همان نتیجه برگردانده می‌شود
      const again = idemGet<SaveResult>(input.idempotencyKey);
      if (again) return { ...again, replayed: true };

      let stream = findCashStream({
        itemId: input.itemId,
        marketId: input.marketId,
        unitId: input.unitId,
        quoteItemId: input.quoteItemId,
        rateType: input.rateType,
      });
      if (!stream) {
        const creation = db().run(
          `INSERT INTO cash_rate (item_id, market_id, unit_id, quote_item_id, rate_type, external_visible, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
          [input.itemId, input.marketId, input.unitId, input.quoteItemId, input.rateType, user.id, now()],
        );
        stream = { id: Number(creation.lastInsertRowid), current_version_id: null };
        audit({
          actorId: user.id,
          action: 'cash_rate.created',
          entityKind: 'cash_rate',
          entityId: stream.id,
          method: mode,
          ip: opts.ip ?? null,
        });
      }
      const streamId = stream.id;
      const currentVersionId = stream.current_version_id;

      const pending = db()
        .query<{ id: number }, [number]>(
          `SELECT id FROM cash_rate_version WHERE rate_id = ? AND status IN ('pending')`,
        )
        .get(streamId);
      if (mode !== 'direct' && pending) {
        throw new WorkflowError('pending_exists', 'برای این نرخ یک پیشنهاد باز در انتظار تأیید وجود دارد.');
      }

      if (currentVersionId) {
        if (!changeReason) {
          throw new WorkflowError('reason', 'برای اصلاح نرخ منتشرشده، ثبت دلیل الزامی است.');
        }
      }

      const lastNumber =
        db()
          .query<{ n: number | null }, [number]>('SELECT MAX(version_number) AS n FROM cash_rate_version WHERE rate_id = ?')
          .get(streamId)?.n ?? 0;
      const versionNumber = lastNumber + 1;

      let status: string;
      let submittedBy: number | null = null;
      let submittedAt: string | null = null;
      let publishedAt: string | null = null;
      let publishedBy: number | null = null;
      let publishMethod: 'normal' | 'direct' | null = null;
      let directReason: string | null = null;
      const ts = now();
      if (mode === 'draft') {
        status = 'draft';
      } else if (mode === 'submit') {
        status = 'pending';
        submittedBy = user.id;
        submittedAt = ts;
      } else {
        status = 'published';
        publishedAt = ts;
        publishedBy = user.id;
        publishMethod = 'direct';
        directReason = requireReason(opts.directReason, 'دلیل انتشار مستقیم');
      }

      // نسخه منتشرشده قبلی باید پیش از درج نسخه جدید جایگزین شود
      // (شاخص یکتای «یک نسخه منتشرشده در هر جریان»)
      if (status === 'published' && currentVersionId) {
        db().run(`UPDATE cash_rate_version SET status = 'superseded' WHERE id = ? AND status = 'published'`, [currentVersionId]);
      }

      const result = db().run(
        `INSERT INTO cash_rate_version
          (rate_id, version_number, base_amount, price, status, supersedes_id, change_reason, created_by, created_at,
           submitted_by, submitted_at, published_by, published_at, publish_method, direct_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          streamId,
          versionNumber,
          baseAmount,
          price,
          status,
          currentVersionId,
          changeReason,
          user.id,
          ts,
          submittedBy,
          submittedAt,
          publishedBy,
          publishedAt,
          publishMethod,
          directReason,
        ],
      );
      const versionId = Number(result.lastInsertRowid);

      if (mode === 'submit') {
        db().run(
          `INSERT INTO approval_request (entity_kind, entity_id, version_id, submitted_by, submitted_at, status)
           VALUES ('cash_rate', ?, ?, ?, ?, 'pending')`,
          [streamId, versionId, user.id, ts],
        );
        recordTiming({
          name: 'cash_rate.submitted',
          userId: user.id,
          entityKind: 'cash_rate',
          entityId: versionId,
          ref: input.formRef ?? null,
        });
      }

      if (mode === 'direct') {
        db().run('UPDATE cash_rate SET current_version_id = ? WHERE id = ?', [versionId, streamId]);
        recordTiming({ name: 'cash_rate.published', userId: user.id, entityKind: 'cash_rate', entityId: versionId });
        audit({
          actorId: user.id,
          action: 'cash_rate.direct_publish',
          entityKind: 'cash_rate',
          entityId: versionId,
          method: 'direct',
          reason: directReason,
          details: { rateId: streamId, versionNumber, item: item.code, price },
          ip: opts.ip ?? null,
        });
      }

      const out: SaveResult = { rateId: streamId, versionId, status, versionNumber };
      idemPut(input.idempotencyKey, `cash.${mode}`, out);
      return out;
    });
  } catch (e) {
    if (e instanceof WorkflowError) throw e;
    return assertNoPendingIndexError(e);
  }
}

/** ارسال یک نسخه پیش‌نویس به صف تأیید */
export function submitCashDraft(user: UserRow, versionId: number, formRef?: string | null): { approvalId: number } {
  if (!can(user, 'cash.submit')) throw new WorkflowError('forbidden', 'مجوز ارسال پیشنهاد را ندارید.');
  return txn(() => {
    const v = db().query<CashVersionRow, [number]>('SELECT * FROM cash_rate_version WHERE id = ?').get(versionId);
    if (!v) throw new WorkflowError('invalid', 'نسخه پیدا نشد.');
    if (v.status !== 'draft') throw new WorkflowError('invalid', 'این نسخه پیش‌نویس نیست.');
    const rate = db()
      .query<{ market_id: number }, [number]>('SELECT market_id FROM cash_rate WHERE id = ?')
      .get(v.rate_id)!;
    const scope = scopeDecision(user, 'market', rate.market_id, false);
    if (!scope.allowed) throw new WorkflowError('forbidden', `اجازه ارسال در این بازار را ندارید (${scope.origin}).`);
    const pending = db()
      .query<{ id: number }, [number, string]>('SELECT id FROM cash_rate_version WHERE rate_id = ? AND status = ?')
      .get(v.rate_id, 'pending');
    if (pending) throw new WorkflowError('pending_exists', 'برای این نرخ یک پیشنهاد باز وجود دارد.');
    const ts = now();
    db().run(`UPDATE cash_rate_version SET status = 'pending', submitted_by = ?, submitted_at = ? WHERE id = ?`, [
      user.id,
      ts,
      versionId,
    ]);
    const res = db().run(
      `INSERT INTO approval_request (entity_kind, entity_id, version_id, submitted_by, submitted_at, status)
       VALUES ('cash_rate', ?, ?, ?, ?, 'pending')`,
      [v.rate_id, versionId, user.id, ts],
    );
    recordTiming({ name: 'cash_rate.submitted', userId: user.id, entityKind: 'cash_rate', entityId: versionId, ref: formRef ?? null });
    audit({ actorId: user.id, action: 'cash_rate.submitted', entityKind: 'cash_rate', entityId: versionId, method: 'normal' });
    return { approvalId: Number(res.lastInsertRowid) };
  });
}

// ---------- کارمزد حواله ----------
export type FeeInput = {
  routeId?: number | null;
  sourceItemId: number;
  sourceMarketId: number;
  destItemId: number;
  destMarketId: number;
  feeType: 'fixed' | 'percent';
  fixedAmount?: string | number | null;
  feeCurrencyItemId?: number | null;
  percent?: string | number | null;
  changeReason?: string | null;
  idempotencyKey?: string | null;
  formRef?: string | null;
};

export function feeBaseLabel(): string {
  return 'مبلغ ارسالی در مبدأ';
}

function validateFee(input: FeeInput) {
  const srcItem = requireActiveItem(input.sourceItemId, 'ارز مبدأ');
  const dstItem = requireActiveItem(input.destItemId, 'ارز مقصد');
  requireActiveMarket(input.sourceMarketId);
  requireActiveMarket(input.destMarketId);
  if (input.sourceItemId === input.destItemId && input.sourceMarketId === input.destMarketId) {
    throw new WorkflowError('invalid', 'مبدأ و مقصد نمی‌توانند یکسان باشند.');
  }
  if (input.sourceItemId !== input.destItemId && !config.allowCrossCurrencyTransferRoutes) {
    throw new WorkflowError(
      'cross_currency_disabled',
      'مسیر با دو ارز متفاوت در این نسخه فعال نیست (O-02). برای فعال‌سازی، ALLOW_CROSS_CURRENCY_TRANSFER_ROUTES=true.',
    );
  }
  if (!['fixed', 'percent'].includes(input.feeType)) throw new WorkflowError('invalid', 'نوع کارمزد نامعتبر است.');
  let fixedAmount: number | null = null;
  let percentBp: number | null = null;
  if (input.feeType === 'fixed') {
    if (!input.feeCurrencyItemId) throw new WorkflowError('invalid', 'ارز کارمزد ثابت الزامی است.');
    requireActiveItem(input.feeCurrencyItemId, 'ارز کارمزد');
    try {
      fixedAmount = parseMoney(input.fixedAmount, 'مبلغ کارمزد ثابت');
    } catch (e) {
      throw new WorkflowError('invalid', e instanceof Error ? e.message : 'مبلغ نامعتبر');
    }
  } else {
    try {
      percentBp = parsePercentBp(input.percent, 'درصد کارمزد');
    } catch (e) {
      throw new WorkflowError('invalid', e instanceof Error ? e.message : 'درصد نامعتبر');
    }
  }
  return { srcItem, dstItem, fixedAmount, percentBp };
}

export function findRouteByEnds(input: {
  sourceItemId: number;
  sourceMarketId: number;
  destItemId: number;
  destMarketId: number;
}) {
  return db()
    .query<{ id: number; current_fee_version_id: number | null }, [number, number, number, number]>(
      `SELECT id, current_fee_version_id FROM transfer_route
       WHERE source_item_id=? AND source_market_id=? AND dest_item_id=? AND dest_market_id=?`,
    )
    .get(input.sourceItemId, input.sourceMarketId, input.destItemId, input.destMarketId);
}

export function ensureRoute(
  user: UserRow,
  input: { sourceItemId: number; sourceMarketId: number; destItemId: number; destMarketId: number },
): number {
  const existing = findRouteByEnds(input);
  if (existing) return existing.id;
  const res = db().run(
    `INSERT INTO transfer_route (source_item_id, source_market_id, dest_item_id, dest_market_id, external_visible, created_by, created_at)
     VALUES (?, ?, ?, ?, 0, ?, ?)`,
    [input.sourceItemId, input.sourceMarketId, input.destItemId, input.destMarketId, user.id, now()],
  );
  const id = Number(res.lastInsertRowid);
  audit({ actorId: user.id, action: 'transfer_route.created', entityKind: 'transfer_route', entityId: id });
  return id;
}

/** ذخیره نسخه کارمزد حواله: draft | submit | direct */
export function saveFeeVersion(
  user: UserRow,
  input: FeeInput,
  mode: 'draft' | 'submit' | 'direct',
  opts: { directReason?: string | null; ip?: string | null } = {},
): SaveResult & { routeId: number } {
  if (mode === 'direct') {
    if (!can(user, 'transfer.publish.direct')) throw new WorkflowError('forbidden', 'مجوز انتشار مستقیم کارمزد حواله را ندارید.');
    requireReason(opts.directReason, 'دلیل انتشار مستقیم');
  } else if (!can(user, 'transfer.submit')) {
    throw new WorkflowError('forbidden', 'مجوز ثبت کارمزد حواله را ندارید.');
  }
  const replay = idemGet<SaveResult & { routeId: number }>(input.idempotencyKey);
  if (replay) return { ...replay, replayed: true };

  const { fixedAmount, percentBp } = validateFee(input);
  if (mode !== 'direct') {
    const s1 = scopeDecision(user, 'market', input.sourceMarketId, false);
    const s2 = scopeDecision(user, 'market', input.destMarketId, false);
    if (!s1.allowed || !s2.allowed) {
      throw new WorkflowError('forbidden', `اجازه ثبت برای این بازارها را ندارید (${s1.origin} / ${s2.origin}).`);
    }
  }
  const changeReason = (input.changeReason ?? '').trim() || null;

  try {
    return txn(() => {
      const again = idemGet<SaveResult & { routeId: number }>(input.idempotencyKey);
      if (again) return { ...again, replayed: true };

      let route = findRouteByEnds(input);
      let routeId: number;
      let currentFeeVersionId: number | null = null;
      if (!route) {
        routeId = ensureRoute(user, input);
      } else {
        routeId = route.id;
        currentFeeVersionId = route.current_fee_version_id;
      }

      const pending = db()
        .query<{ id: number }, [number]>(`SELECT id FROM transfer_fee_version WHERE route_id = ? AND status = 'pending'`)
        .get(routeId);
      if (mode !== 'direct' && pending) throw new WorkflowError('pending_exists', 'برای این مسیر یک پیشنهاد باز وجود دارد.');
      if (currentFeeVersionId && mode !== 'direct' && !changeReason) {
        throw new WorkflowError('reason', 'برای اصلاح کارمزد منتشرشده، ثبت دلیل الزامی است.');
      }
      const lastNumber =
        db()
          .query<{ n: number | null }, [number]>('SELECT MAX(version_number) AS n FROM transfer_fee_version WHERE route_id = ?')
          .get(routeId)?.n ?? 0;
      const versionNumber = lastNumber + 1;
      const ts = now();
      let status: string = 'draft';
      let submittedBy: number | null = null;
      let submittedAt: string | null = null;
      let publishedAt: string | null = null;
      let publishedBy: number | null = null;
      let publishMethod: string | null = null;
      let directReason: string | null = null;
      if (mode === 'submit') {
        status = 'pending';
        submittedBy = user.id;
        submittedAt = ts;
      } else if (mode === 'direct') {
        status = 'published';
        publishedAt = ts;
        publishedBy = user.id;
        publishMethod = 'direct';
        directReason = requireReason(opts.directReason, 'دلیل انتشار مستقیم');
      }

      if (status === 'published' && currentFeeVersionId) {
        db().run(`UPDATE transfer_fee_version SET status = 'superseded' WHERE id = ? AND status = 'published'`, [currentFeeVersionId]);
      }

      const res = db().run(
        `INSERT INTO transfer_fee_version
          (route_id, version_number, fee_type, fixed_amount, fee_currency_item_id, percent_bp, percent_base,
           status, supersedes_id, change_reason, created_by, created_at, submitted_by, submitted_at,
           published_by, published_at, publish_method, direct_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          routeId,
          versionNumber,
          input.feeType,
          fixedAmount,
          input.feeType === 'fixed' ? input.feeCurrencyItemId ?? null : null,
          percentBp,
          input.feeType === 'percent' ? 'source_send_amount' : null,
          status,
          currentFeeVersionId,
          changeReason,
          user.id,
          ts,
          submittedBy,
          submittedAt,
          publishedBy,
          publishedAt,
          publishMethod,
          directReason,
        ],
      );
      const versionId = Number(res.lastInsertRowid);

      if (mode === 'submit') {
        db().run(
          `INSERT INTO approval_request (entity_kind, entity_id, version_id, submitted_by, submitted_at, status)
           VALUES ('transfer_fee', ?, ?, ?, ?, 'pending')`,
          [routeId, versionId, user.id, ts],
        );
        recordTiming({ name: 'transfer_fee.submitted', userId: user.id, entityKind: 'transfer_fee', entityId: versionId, ref: input.formRef ?? null });
      }
      if (mode === 'direct') {
        db().run('UPDATE transfer_route SET current_fee_version_id = ? WHERE id = ?', [versionId, routeId]);
        recordTiming({ name: 'transfer_fee.published', userId: user.id, entityKind: 'transfer_fee', entityId: versionId });
        audit({
          actorId: user.id,
          action: 'transfer_fee.direct_publish',
          entityKind: 'transfer_fee',
          entityId: versionId,
          method: 'direct',
          reason: directReason,
          details: { routeId, versionNumber, feeType: input.feeType, fixedAmount, percentBp },
          ip: opts.ip ?? null,
        });
      }
      const out = { rateId: routeId, routeId, versionId, status, versionNumber };
      idemPut(input.idempotencyKey, `fee.${mode}`, out);
      return out;
    });
  } catch (e) {
    if (e instanceof WorkflowError) throw e;
    return assertNoPendingIndexError(e);
  }
}

// ---------- صف تأیید ----------
export function pendingApprovals(): (ApprovalRow & { submitter: string; summary: string })[] {
  return db()
    .query<ApprovalRow & { submitter: string; summary: string }, []>(
      `SELECT ar.*, u.full_name AS submitter,
        CASE ar.entity_kind
          WHEN 'cash_rate' THEN (
            SELECT i.name_fa || ' در ' || m.name_fa || ' — ' || v.version_number
            FROM cash_rate_version v JOIN cash_rate r ON r.id = v.rate_id
            JOIN item i ON i.id = r.item_id JOIN market m ON m.id = r.market_id
            WHERE v.id = ar.version_id)
          ELSE (
            SELECT si.name_fa || ' ' || sm.name_fa || ' ← ' || di.name_fa || ' ' || dm.name_fa
            FROM transfer_fee_version v JOIN transfer_route tr ON tr.id = v.route_id
            JOIN item si ON si.id = tr.source_item_id JOIN market sm ON sm.id = tr.source_market_id
            JOIN item di ON di.id = tr.dest_item_id JOIN market dm ON dm.id = tr.dest_market_id
            WHERE v.id = ar.version_id)
        END AS summary
       FROM approval_request ar JOIN app_user u ON u.id = ar.submitted_by
       WHERE ar.status = 'pending'
       ORDER BY ar.submitted_at ASC, ar.id ASC`,
    )
    .all();
}

export type DecisionResult = {
  ok: true;
  published: boolean;
  replayed?: boolean;
};

function separationEnforced(): boolean {
  return setting('enforce_submitter_approver_separation', '1') === '1';
}

/** تا��ید پیشنهاد در صف مشترک (D-05) با کنترل تعارض و جدایی ارسال‌کننده/تأییدکننده (A-05) */
export function approveRequest(
  user: UserRow,
  approvalId: number,
  opts: { idempotencyKey?: string | null; reason?: string | null; ip?: string | null } = {},
): DecisionResult {
  const initial = db().query<ApprovalRow, [number]>('SELECT * FROM approval_request WHERE id = ?').get(approvalId);
  if (!initial) throw new WorkflowError('invalid', 'درخواست تأیید پیدا نشد.');
  const perm = initial.entity_kind === 'cash_rate' ? 'cash.approve' : 'transfer.approve';
  if (!can(user, perm)) throw new WorkflowError('forbidden', 'مجوز تأیید این نوع نرخ را ندارید.');

  const replay = idemGet<DecisionResult>(opts.idempotencyKey);
  if (replay) return { ...replay, replayed: true };

  const outcome = txn((): DecisionResult | { conflict: true } => {
    const again = idemGet<DecisionResult>(opts.idempotencyKey);
    if (again) return { ...again, replayed: true };
    const req = db().query<ApprovalRow, [number]>('SELECT * FROM approval_request WHERE id = ?').get(approvalId)!;
    if (req.status === 'approved') {
      const out: DecisionResult = { ok: true, published: true, replayed: true };
      idemPut(opts.idempotencyKey, 'approval.approve', out);
      return out;
    }
    if (req.status !== 'pending') {
      throw new WorkflowError('not_pending', 'این پیشنهاد دیگر در انتظار تأیید نیست.');
    }
    if (separationEnforced() && req.submitted_by === user.id) {
      throw new WorkflowError('separation', 'ارسال‌کننده و تأییدکننده باید متفاوت باشند (A-05).');
    }
    const ts = now();

    if (req.entity_kind === 'cash_rate') {
      const v = db().query<CashVersionRow, [number]>('SELECT * FROM cash_rate_version WHERE id = ?').get(req.version_id);
      if (!v) throw new WorkflowError('invalid', 'نسخه پیدا نشد.');
      const stream = db()
        .query<{ id: number; current_version_id: number | null }, [number]>('SELECT id, current_version_id FROM cash_rate WHERE id = ?')
        .get(req.entity_id)!;
      const current = stream.current_version_id
        ? db().query<CashVersionRow, [number]>('SELECT * FROM cash_rate_version WHERE id = ?').get(stream.current_version_id)
        : null;
      const conflict = Boolean(current && current.published_at && current.published_at > req.submitted_at);
      if (conflict || v.status !== 'pending') {
        db().run(`UPDATE approval_request SET status = 'superseded', decided_at = ?, decided_by = ?, decision_reason = ? WHERE id = ?`, [
          ts,
          user.id,
          'نسخه جدیدتری پس از ارسال این پیشنهاد منتشر شده است.',
          approvalId,
        ]);
        db().run(`UPDATE cash_rate_version SET status = 'superseded' WHERE id = ? AND status = 'pending'`, [v.id]);
        audit({
          actorId: user.id,
          action: 'approval.conflict',
          entityKind: 'cash_rate',
          entityId: v.id,
          method: 'normal',
          details: { approvalId, currentVersionId: current?.id ?? null, currentPublishedAt: current?.published_at ?? null },
          ip: opts.ip ?? null,
        });
        // ثبت وضعیت تعارض باید ماندگار شود، پس تراکنش را با خطا برنمی‌گردانیم
        return { conflict: true };
      }
      if (current) {
        db().run(`UPDATE cash_rate_version SET status = 'superseded' WHERE id = ?`, [current.id]);
      }
      db().run(
        `UPDATE cash_rate_version SET status = 'published', approved_at = ?, published_at = ?, published_by = ?,
           publish_method = 'normal' WHERE id = ?`,
        [ts, ts, user.id, v.id],
      );
      db().run('UPDATE cash_rate SET current_version_id = ? WHERE id = ?', [v.id, stream.id]);
      db().run(
        `UPDATE approval_request SET status = 'approved', decided_by = ?, decided_at = ?, decision_reason = ? WHERE id = ?`,
        [user.id, ts, (opts.reason ?? '').trim() || null, approvalId],
      );
      recordTiming({ name: 'cash_rate.approved', userId: user.id, entityKind: 'cash_rate', entityId: v.id });
      recordTiming({ name: 'cash_rate.published', userId: user.id, entityKind: 'cash_rate', entityId: v.id });
      audit({
        actorId: user.id,
        action: 'cash_rate.published',
        entityKind: 'cash_rate',
        entityId: v.id,
        method: 'normal',
        details: { approvalId, versionNumber: v.version_number, supersedes: current?.id ?? null },
        ip: opts.ip ?? null,
      });
    } else {
      const v = db().query<FeeVersionRow, [number]>('SELECT * FROM transfer_fee_version WHERE id = ?').get(req.version_id);
      if (!v) throw new WorkflowError('invalid', 'نسخه پیدا نشد.');
      const route = db()
        .query<{ id: number; current_fee_version_id: number | null }, [number]>(
          'SELECT id, current_fee_version_id FROM transfer_route WHERE id = ?',
        )
        .get(req.entity_id)!;
      const current = route.current_fee_version_id
        ? db().query<FeeVersionRow, [number]>('SELECT * FROM transfer_fee_version WHERE id = ?').get(route.current_fee_version_id)
        : null;
      const conflict = Boolean(current && current.published_at && current.published_at > req.submitted_at);
      if (conflict || v.status !== 'pending') {
        db().run(`UPDATE approval_request SET status = 'superseded', decided_at = ?, decided_by = ?, decision_reason = ? WHERE id = ?`, [
          ts,
          user.id,
          'نسخه جدیدتری پس از ارسال این پیشنهاد منتشر شده است.',
          approvalId,
        ]);
        db().run(`UPDATE transfer_fee_version SET status = 'superseded' WHERE id = ? AND status = 'pending'`, [v.id]);
        audit({ actorId: user.id, action: 'approval.conflict', entityKind: 'transfer_fee', entityId: v.id, details: { approvalId } });
        return { conflict: true };
      }
      if (current) db().run(`UPDATE transfer_fee_version SET status = 'superseded' WHERE id = ?`, [current.id]);
      db().run(
        `UPDATE transfer_fee_version SET status = 'published', approved_at = ?, published_at = ?, published_by = ?,
           publish_method = 'normal' WHERE id = ?`,
        [ts, ts, user.id, v.id],
      );
      db().run('UPDATE transfer_route SET current_fee_version_id = ? WHERE id = ?', [v.id, route.id]);
      db().run(
        `UPDATE approval_request SET status = 'approved', decided_by = ?, decided_at = ?, decision_reason = ? WHERE id = ?`,
        [user.id, ts, (opts.reason ?? '').trim() || null, approvalId],
      );
      recordTiming({ name: 'transfer_fee.approved', userId: user.id, entityKind: 'transfer_fee', entityId: v.id });
      recordTiming({ name: 'transfer_fee.published', userId: user.id, entityKind: 'transfer_fee', entityId: v.id });
      audit({
        actorId: user.id,
        action: 'transfer_fee.published',
        entityKind: 'transfer_fee',
        entityId: v.id,
        method: 'normal',
        details: { approvalId, versionNumber: v.version_number },
        ip: opts.ip ?? null,
      });
    }
    const out: DecisionResult = { ok: true, published: true };
    idemPut(opts.idempotencyKey, 'approval.approve', out);
    return out;
  });
  if ('conflict' in outcome) {
    throw new WorkflowError(
      'conflict',
      'تعارض: پس از ارسال این پیشنهاد، نسخه جدیدتری منتشر شده است. پیشنهاد قدیمی جایگزین نرخ جاری نمی‌شود.',
    );
  }
  return outcome;
}

export function returnRequest(
  user: UserRow,
  approvalId: number,
  reason: string,
  opts: { ip?: string | null } = {},
): void {
  const req = db().query<ApprovalRow, [number]>('SELECT * FROM approval_request WHERE id = ?').get(approvalId);
  if (!req) throw new WorkflowError('invalid', 'درخواست تأیید پیدا نشد.');
  const perm = req.entity_kind === 'cash_rate' ? 'cash.approve' : 'transfer.approve';
  if (!can(user, perm)) throw new WorkflowError('forbidden', 'مجوز بررسی این نوع نرخ را ندارید.');
  const r = requireReason(reason, 'دلیل برگشت');
  txn(() => {
    const fresh = db().query<ApprovalRow, [number]>('SELECT * FROM approval_request WHERE id = ?').get(approvalId)!;
    if (fresh.status !== 'pending') throw new WorkflowError('not_pending', 'این پیشنهاد دیگر در انتظار تأیید نیست.');
    const ts = now();
    db().run(
      `UPDATE approval_request SET status = 'returned', decided_by = ?, decided_at = ?, decision_reason = ? WHERE id = ?`,
      [user.id, ts, r, approvalId],
    );
    if (fresh.entity_kind === 'cash_rate') {
      db().run(`UPDATE cash_rate_version SET status = 'returned' WHERE id = ? AND status = 'pending'`, [fresh.version_id]);
    } else {
      db().run(`UPDATE transfer_fee_version SET status = 'returned' WHERE id = ? AND status = 'pending'`, [fresh.version_id]);
    }
    audit({
      actorId: user.id,
      action: 'approval.returned',
      entityKind: fresh.entity_kind,
      entityId: fresh.version_id,
      reason: r,
      method: 'normal',
      details: { approvalId },
      ip: opts.ip ?? null,
    });
    recordTiming({ name: `${fresh.entity_kind}.returned`, userId: user.id, entityKind: fresh.entity_kind, entityId: fresh.version_id });
  });
}

/** فعال/غیرفعال کردن نمایش بیرونی یک نرخ یا مسیر (فقط ادمین) */
export function setExternalVisibility(
  user: UserRow,
  kind: 'cash_rate' | 'transfer_fee',
  id: number,
  value: boolean,
  ip: string | null = null,
): void {
  if (!isAdminish(user)) throw new WorkflowError('forbidden', 'فقط ادمین می‌تواند وضعیت نمایش بیرونی را تغییر دهد.');
  const table = kind === 'cash_rate' ? 'cash_rate' : 'transfer_route';
  const exists = db().query<{ id: number }, [number]>(`SELECT id FROM ${table} WHERE id = ?`).get(id);
  if (!exists) throw new WorkflowError('invalid', 'مورد پیدا نشد.');
  db().run(`UPDATE ${table} SET external_visible = ? WHERE id = ?`, [value ? 1 : 0, id]);
  audit({
    actorId: user.id,
    action: 'external_visibility.changed',
    entityKind: kind,
    entityId: id,
    method: 'admin',
    details: { value },
    ip,
  });
}
