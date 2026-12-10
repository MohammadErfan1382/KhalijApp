/**
 * آزمون دود اتصال به مرورگر مدیریت‌شده Browserless.
 *
 *   BROWSERLESS_TOKEN=... bun run browser:check [URL]
 *
 * مرورگر محلی اجرا نمی‌شود؛ فقط یک مرورگر Playwright با CDP به Browserless
 * وصل می‌شود و صفحه عمومی پیش‌فرض (https://example.com/) را باز می‌کند.
 * توکن تنها از BROWSERLESS_TOKEN خوانده می‌شود و هرگز چاپ نمی‌شود.
 */
import { chromium } from 'playwright-core';
import { browserlessConnectionUrl, config } from '../config';

const timeout = 30_000;

function redact(message: string): string {
  const token = config.browserless.token;
  return token === '' ? message : message.split(token).join('***');
}

/** نشانی هدف را از آرگومان خط فرمان می‌خواند؛ فقط http و https پذیرفته می‌شود. */
function targetUrl(raw: string | undefined): string {
  const value = raw ?? 'https://example.com/';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`نشانی نامعتبر است: ${value}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`فقط نشانی http یا https پذیرفته می‌شود: ${value}`);
  }
  return url.toString();
}

async function main(): Promise<void> {
  const url = targetUrl(process.argv[2]);
  if (!config.browserless.configured) {
    console.error('BROWSERLESS_TOKEN تنظیم نشده است؛ توکن را از داشبورد Browserless در .env قرار دهید.');
    process.exit(1);
  }
  const browser = await chromium.connectOverCDP(browserlessConnectionUrl(config.browserless), { timeout });
  try {
    const context = browser.contexts()[0];
    if (context === undefined) throw new Error('مرورگر راه دور هیچ context پیش‌فرضی برنگرداند.');
    const page = await context.newPage();
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
    const status = response === null ? 'نامشخص' : String(response.status());
    console.log(`Browserless پاسخ داد: «${await page.title()}» — ${url} (HTTP ${status})`);
  } finally {
    await browser.close();
  }
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`اتصال به Browserless ناموفق بود: ${redact(message)}`);
  process.exit(1);
}
