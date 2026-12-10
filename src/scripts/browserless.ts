/**
 * آزمون دود اتصال به مرورگر مدیریت‌شده Browserless (فقط ابزار توسعه).
 *
 *   BROWSERLESS_TOKEN=... bun run browser:check [URL]
 *
 * مرورگر محلی اجرا نمی‌شود؛ Chromium روی Browserless با CDP اجرا می‌شود و
 * صفحهٔ پیش‌فرض https://example.com/ باز می‌شود. توکن فقط از محیط خوانده
 * می‌شود و در پیام خطا پوشانده می‌شود.
 */
import { chromium } from 'playwright-core';

const token = Bun.env.BROWSERLESS_TOKEN ?? '';
if (token === '') {
  console.error('BROWSERLESS_TOKEN تنظیم نشده است؛ توکن را از داشبورد Browserless در .env قرار دهید.');
  process.exit(1);
}

const endpoint = new URL(Bun.env.BROWSERLESS_ENDPOINT || 'wss://production-sfo.browserless.io');
endpoint.searchParams.set('token', token);
const targetUrl = process.argv[2] ?? 'https://example.com/';
const timeout = 30_000;

try {
  const browser = await chromium.connectOverCDP(endpoint.toString(), { timeout });
  try {
    const context = browser.contexts()[0];
    if (!context) throw new Error('مرورگر راه دور context پیش‌فرض ندارد.');
    const page = await context.newPage();
    const response = await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout });
    const status = response ? String(response.status()) : 'نامشخص';
    console.log(`Browserless پاسخ داد: «${await page.title()}» — ${targetUrl} (HTTP ${status})`);
  } finally {
    await browser.close();
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`اتصال به Browserless ناموفق بود: ${message.split(token).join('***')}`);
  process.exit(1);
}
