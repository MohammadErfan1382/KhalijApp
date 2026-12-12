import { Pg } from '../../src/pg';

/** یک فرآیند مستقل: تلاش برای انتشار هم‌زمان یک نسخه روی یک نرخ. ۰ = موفق، ۱ = رد شد. */
const url = Bun.argv[2]!;
const rateId = Number(Bun.argv[3]);
const price = Number(Bun.argv[4] ?? '100000');

const pg = new Pg(url);
try {
  await pg.run(
    `INSERT INTO cash_rate_version (rate_id, version_number, base_amount, price, status, created_by, created_at, published_at, published_by, publish_method)
     VALUES (?, ?, 1, ?, 'published', 1, ?, ?, 1, 'normal')`,
    [rateId, price, price, new Date().toISOString(), new Date().toISOString()],
  );
  await pg.close();
  process.exit(0);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  await pg.close();
  process.exit(message.includes('duplicate key value') || message.includes('unique') ? 1 : 2);
}
