import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');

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
