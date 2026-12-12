import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');

const ciWorkflow = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');

/** شناسهٔ کارها (`jobs`) در فایل workflow؛ نام بررسی CI همین است */
function ciJobs(): string[] {
  const lines = ciWorkflow.split(/\r?\n/);
  const start = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  const jobs: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const id = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/)?.[1];
    if (id) jobs.push(id);
    else if (line.trim() && !line.startsWith(' ')) break;
  }
  return jobs;
}

/** شمار آزمون‌های تعریف‌شده در فایل‌های tests/*.test.ts */
function declaredTests(): number {
  const dir = join(root, 'tests');
  return readdirSync(dir)
    .filter((name) => name.endsWith('.test.ts'))
    .reduce((sum, name) => sum + (readFileSync(join(dir, name), 'utf8').match(/^\s*test\(/gm)?.length ?? 0), 0);
}

/** رقم‌های فارسی مستندات را به رقم لاتین برمی‌گرداند */
function faToAscii(text: string): string {
  return text.replace(/[۰-۹]/g, (digit) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(digit)));
}

/** دستورهای اجرایی (`run`) فایل workflow، به همان ترتیب */
function ciSteps(): string[] {
  return ciWorkflow
    .split(/\r?\n/)
    .map((line) => line.match(/^\s*run:\s*(.+)$/)?.[1]?.trim())
    .filter((step): step is string => Boolean(step));
}

/** فقط بخش `## CI` از README */
function readmeCiSection(): string {
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  const start = readme.indexOf('## CI');
  const end = readme.indexOf('\n## ', start + 1);
  return start === -1 ? '' : readme.slice(start, end === -1 ? undefined : end);
}

type Package = { scripts?: Record<string, string> };

/** مسیرهای فایل داخل یک دستور را برمی‌گرداند، مثل `bun run src/seed.ts` */
function fileRefs(command: string): string[] {
  return command.split(/[\s&|;]+/).filter((token) => /^(\.\/)?[\w@./-]+\.(ts|js|mjs|cjs)$/.test(token));
}

describe('package.json', () => {
  test('هر اسکریپت به فایل موجود اشاره می‌کند', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Package;
    const missing: string[] = [];
    for (const [name, command] of Object.entries(pkg.scripts ?? {})) {
      for (const ref of fileRefs(command)) {
        if (!existsSync(join(root, ref))) missing.push(`${name} → ${ref}`);
      }
    }
    expect(missing).toEqual([]);
  });
});

describe('مستندات و CI', () => {
  const docs = ['README.md', 'docs/OPERATIONS.md'];

  test('نام بررسی CI در README و OPERATIONS با ci.yml یکی است', () => {
    const jobs = ciJobs();
    expect(jobs).toEqual(['check']);
    const checkName = `\`${jobs[0]}\``;
    const mismatched = docs.filter((doc) => !readFileSync(join(root, doc), 'utf8').includes(checkName));
    expect(mismatched).toEqual([]);
  });

  test('شمار آزمون در README و OPERATIONS با آزمون‌های واقعی یکی است', () => {
    const actual = declaredTests();
    const wrong: string[] = [];
    for (const doc of docs) {
      // «بخش ۳ آزمون نشده‌اند» شمار آزمون نیست؛ ارجاع به بخش است
      const numbers = faToAscii(readFileSync(join(root, doc), 'utf8')).match(/(?<!بخش )\d+ آزمون(?! نشده)/g) ?? [];
      for (const entry of numbers) {
        if (Number(entry.split(' ')[0]) !== actual) wrong.push(`${doc}: ${entry} (واقعی: ${actual})`);
      }
      if (numbers.length === 0) wrong.push(`${doc}: شمار آزمون‌ها نیامده است`);
    }
    expect(wrong).toEqual([]);
  });

  test('مرحله‌های ci.yml با فهرست مرحله‌های README یکی است', () => {
    const steps = ciSteps();
    expect(steps.length).toBeGreaterThan(0);
    const section = readmeCiSection();
    const problems: string[] = [];
    let previous = -1;
    for (const step of steps) {
      const at = section.indexOf('`' + step + '`');
      if (at === -1) problems.push(`در README نیست: ${step}`);
      else if (at < previous) problems.push(`ترتیب مرحله در README جابه‌جا شده: ${step}`);
      else previous = at;
    }
    expect(problems).toEqual([]);
  });
});
