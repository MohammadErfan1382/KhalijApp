import { db, now } from './db';

export function recordTiming(input: {
  name: string;
  userId?: number | null;
  entityKind?: string | null;
  entityId?: number | null;
  ref?: string | null;
  meta?: unknown;
}): void {
  db().run(
    'INSERT INTO timing_event (name, user_id, entity_kind, entity_id, ref, at, meta) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [
      input.name,
      input.userId ?? null,
      input.entityKind ?? null,
      input.entityId ?? null,
      input.ref ?? null,
      now(),
      input.meta === undefined ? null : JSON.stringify(input.meta),
    ],
  );
}

export type Stats = { count: number; median: number | null; p90: number | null; avg: number | null };

export function stats(values: number[]): Stats {
  const v = values.filter((n) => Number.isFinite(n) && n >= 0).sort((a, b) => a - b);
  if (v.length === 0) return { count: 0, median: null, p90: null, avg: null };
  const pick = (q: number): number => {
    const idx = Math.min(v.length - 1, Math.max(0, Math.ceil(q * v.length) - 1));
    return v[idx] ?? 0;
  };
  const sum = v.reduce((a, b) => a + b, 0);
  return { count: v.length, median: pick(0.5), p90: pick(0.9), avg: sum / v.length };
}

const seconds = (fromIso: string | null, toIso: string | null): number | null => {
  if (!fromIso || !toIso) return null;
  const d = (new Date(toIso).getTime() - new Date(fromIso).getTime()) / 1000;
  return Number.isFinite(d) && d >= 0 ? d : null;
};

export type PilotMetrics = {
  formToSubmit: Stats;
  queueWait: Stats;
  approveToPublish: Stats;
  submitToPublish: Stats;
  perOperator: { userId: number; name: string; formOpenToSubmit: Stats; submissions: number }[];
  pendingCount: number;
  returnedCount: number;
  publishedCount: number;
};

/** سنجش پایلوت: زمان بازشدن فرم تا ثبت، انتظار صف (مستقل) و تأیید تا انتشار (مستقل) */
export function pilotMetrics(): PilotMetrics {
  // بازشدن فرم → ثبت: جفت رویدادهای هم‌ref
  const opens = db()
    .query<{ ref: string; user_id: number | null; at: string }, []>(
      `SELECT ref, user_id, at FROM timing_event WHERE name LIKE '%.form_opened' AND ref IS NOT NULL`,
    )
    .all();
  const submits = db()
    .query<{ ref: string; at: string }, []>(`SELECT ref, at FROM timing_event WHERE name LIKE '%.submitted' AND ref IS NOT NULL`)
    .all();
  const submitByRef = new Map(submits.map((s) => [s.ref, s.at]));
  const allFormDurations: number[] = [];
  const perUser = new Map<number, number[]>();
  for (const o of opens) {
    const end = submitByRef.get(o.ref);
    const d = seconds(o.at, end ?? null);
    if (d === null) continue;
    allFormDurations.push(d);
    if (o.user_id) {
      const arr = perUser.get(o.user_id) ?? [];
      arr.push(d);
      perUser.set(o.user_id, arr);
    }
  }

  const requests = db()
    .query<{ submitted_at: string; decided_at: string | null; published_at: string | null; submitted_by: number }, []>(
      `SELECT ar.submitted_at, ar.decided_at, v.published_at, ar.submitted_by
       FROM approval_request ar
       LEFT JOIN cash_rate_version v ON ar.entity_kind = 'cash_rate' AND v.id = ar.version_id
       WHERE ar.status = 'approved'`,
    )
    .all();
  const feeRequests = db()
    .query<{ submitted_at: string; decided_at: string | null; published_at: string | null; submitted_by: number }, []>(
      `SELECT ar.submitted_at, ar.decided_at, v.published_at, ar.submitted_by
       FROM approval_request ar
       LEFT JOIN transfer_fee_version v ON ar.entity_kind = 'transfer_fee' AND v.id = ar.version_id
       WHERE ar.status = 'approved'`,
    )
    .all();
  const all = [...requests, ...feeRequests];

  const queueWait = all.map((r) => seconds(r.submitted_at, r.decided_at)).filter((n): n is number => n !== null);
  const approveToPublish = all.map((r) => seconds(r.decided_at, r.published_at)).filter((n): n is number => n !== null);
  const submitToPublish = all.map((r) => seconds(r.submitted_at, r.published_at)).filter((n): n is number => n !== null);

  const perOperator = Array.from(perUser.entries()).map(([userId, durations]) => {
    const u = db().query<{ full_name: string }, [number]>('SELECT full_name FROM app_user WHERE id = ?').get(userId);
    return {
      userId,
      name: u?.full_name ?? String(userId),
      formOpenToSubmit: stats(durations),
      submissions: durations.length,
    };
  });

  const pendingCount = db().query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM approval_request WHERE status = 'pending'`).get()!.c;
  const returnedCount = db().query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM approval_request WHERE status = 'returned'`).get()!.c;
  const publishedCount = db()
    .query<{ c: number }, []>(
      `SELECT (SELECT COUNT(*) FROM cash_rate_version WHERE status='published') +
              (SELECT COUNT(*) FROM transfer_fee_version WHERE status='published') AS c`,
    )
    .get()!.c;

  return {
    formToSubmit: stats(allFormDurations),
    queueWait: stats(queueWait),
    approveToPublish: stats(approveToPublish),
    submitToPublish: stats(submitToPublish),
    perOperator,
    pendingCount,
    returnedCount,
    publishedCount,
  };
}
