import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';
import { migratePg, pgColumns, isConfigured, databaseUrl, Pg } from '../src/pg';
import { db, migrate, openDb, closeDb } from '../src/db';

/**
 * اسکیمای PostgreSQL در برابر پایگاه‌دادهٔ SQLite مقایسه می‌شود و رفتار
 * شاخص یکتای «یک نسخهٔ منتشرشده برای هر نرخ» با چند فرآیند هم‌زمان آزموده می‌شود.
 * بدون DATABASE_URL این آزمون‌ها رد می‌شوند.
 */
const integration = isConfigured() ? describe : describe.skip;

integration('PostgreSQL', () => {
  let pg: Pg;

  async function resetSchema(): Promise<void> {
    const admin = new Pg(databaseUrl());
    await admin.run('DROP SCHEMA public CASCADE');
    await admin.run('CREATE SCHEMA public');
    await admin.close();
  }

  beforeAll(async () => {
    await resetSchema();
    pg = new Pg();
    await migratePg(pg);
  });

  afterAll(async () => {
    await pg?.close();
  });

  test('اسکیمای PostgreSQL بی‌خطا اعمال می‌شود و جدول‌های اصلی را می‌سازد', async () => {
    const tables = await pg.all<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`,
    );
    const names = tables.map((t) => t.table_name);
    expect(names).toContain('cash_rate');
    expect(names).toContain('cash_rate_version');
    expect(names).toContain('approval_request');
    expect(names).toContain('audit_event');
    expect(names).toContain('app_user');
    expect(names.length).toBe(28);
  });

  test('جدول‌ها و ستون‌های PostgreSQL با SQLite یکی است', async () => {
    openDb(':memory:');
    await migrate(db());
    const sqliteTables = await db()
      .query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
      .all();
    const columnsByTable = new Map<string, string[]>();
    for (const { name } of sqliteTables) {
      const cols = await db()
        .query<{ name: string }, []>(`PRAGMA table_info(${name})`)
        .all();
      columnsByTable.set(
        name,
        cols.map((c) => c.name),
      );
    }
    closeDb();

    const pgCols = await pgColumns(pg);
    expect([...pgCols.keys()].sort()).toEqual([...columnsByTable.keys()].sort());
    for (const [table, columns] of columnsByTable) {
      expect(pgCols.get(table) ?? []).toEqual(columns);
    }
  });

  test('چند فرآیند هم‌زمان فقط یک نسخهٔ منتشرشده می‌سازند', async () => {
    const now = new Date().toISOString();
    const usd = (await pg.get<{ id: number }>(`INSERT INTO item (kind, code, name_fa, created_at) VALUES ('fiat', 'USD', 'دلار', ?) RETURNING id`, [now]))!.id;
    const irt = (await pg.get<{ id: number }>(`INSERT INTO item (kind, code, name_fa, created_at) VALUES ('fiat', 'IRT', 'تومان', ?) RETURNING id`, [now]))!.id;
    const unit = (await pg.get<{ id: number }>(`INSERT INTO item_unit (item_id, code, name_fa) VALUES (?, 'unit', 'واحد') RETURNING id`, [usd]))!.id;
    const country = (await pg.get<{ id: number }>(`INSERT INTO country (code, name_fa) VALUES ('IR', 'ایران') RETURNING id`))!.id;
    const market = (
      await pg.get<{ id: number }>(
        `INSERT INTO market (code, name_fa, geo_level, country_id, created_at) VALUES ('TEHRAN', 'تهران', 'country', ?, ?) RETURNING id`,
        [country, now],
      )
    )!.id;
    const rate = (
      await pg.get<{ id: number }>(
        `INSERT INTO cash_rate (item_id, market_id, unit_id, quote_item_id, rate_type, created_at)
         VALUES (?, ?, ?, ?, 'buy', ?) RETURNING id`,
        [usd, market, unit, irt, now],
      )
    )!.id;

    const worker = join(process.cwd(), 'tests', 'fixtures', 'pg-race.ts');
    const children = Array.from({ length: 4 }, (_, i) =>
      Bun.spawn([process.execPath, 'run', worker, databaseUrl(), String(rate), String(100000 + i)], {
        stdout: 'ignore',
        stderr: 'ignore',
      }),
    );
    const codes = await Promise.all(children.map((c) => c.exited));
    expect(codes.filter((c) => c === 0).length).toBe(1);
    expect(codes.filter((c) => c === 1).length).toBe(3);

    const published = await pg.get<{ c: number }>(
      `SELECT COUNT(*) AS c FROM cash_rate_version WHERE rate_id = ? AND status = 'published'`,
      [rate],
    );
    expect(published!.c).toBe(1);
  });
});
