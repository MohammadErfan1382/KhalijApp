import { db, now } from './db';

export type AuditInput = {
  actorId: number | null;
  action: string;
  entityKind?: string | null;
  entityId?: number | null;
  method?: string | null;
  reason?: string | null;
  details?: unknown;
  ip?: string | null;
};

/** ثبت تغییرات حساس همراه با هویت عامل و زمان */
export function audit(input: AuditInput): void {
  db().run(
    `INSERT INTO audit_event (at, actor_id, action, entity_kind, entity_id, method, reason, details, ip)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      now(),
      input.actorId,
      input.action,
      input.entityKind ?? null,
      input.entityId ?? null,
      input.method ?? null,
      input.reason ?? null,
      input.details === undefined ? null : JSON.stringify(input.details),
      input.ip ?? null,
    ],
  );
}

export type AuditRow = {
  id: number;
  at: string;
  actor_id: number | null;
  actor_name: string | null;
  action: string;
  entity_kind: string | null;
  entity_id: number | null;
  method: string | null;
  reason: string | null;
  details: string | null;
  ip: string | null;
};

export function recentAudit(limit = 100, action?: string): AuditRow[] {
  const sql = `SELECT a.*, u.full_name AS actor_name
               FROM audit_event a LEFT JOIN app_user u ON u.id = a.actor_id
               ${action ? 'WHERE a.action = ?' : ''}
               ORDER BY a.id DESC LIMIT ?`;
  return action ? db().query<AuditRow, [string, number]>(sql).all(action, limit) : db().query<AuditRow, [number]>(sql).all(limit);
}
