import { config } from '../config';
import { db, migrate } from '../db';

const applied = migrate(db());
if (applied.length === 0) console.log('همه migrationها قبلاً اعمال شده‌اند.');
else console.log(`اعمال شد: ${applied.join(', ')}`);
console.log(`پایگاه‌داده: ${config.dbPath}`);
