import { Pg, isConfigured, migratePg, databaseUrl } from '../pg';

if (!isConfigured()) {
  console.error('DATABASE_URL تنظیم نشده است؛ مهاجرت PostgreSQL اجرا نشد.');
  process.exit(1);
}

const pg = new Pg();
const applied = await migratePg(pg);
if (applied.length === 0) console.log('همه migrationهای PostgreSQL قبلاً اعمال شده‌اند.');
else console.log(`اعمال شد: ${applied.join(', ')}`);
const host = new URL(databaseUrl()).host;
console.log(`پایگاه‌داده: postgres://${host}`);
await pg.close();
