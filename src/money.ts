/**
 * مبالغ پولی دقیق.
 * تصمیم فنی: ذخیره به صورت INTEGER با مقیاس ۱۰^۴ (چهار رقم اعشار) تا محاسبات
 * بدون خطای ممیز شناور انجام شود. سقف مجاز هر مبلغ ۱۰^۱۱ واحد است تا مقدار
 * ذخیره‌شده در محدوده امن Number بماند. اعتبارسنجی در ورودی انجام می‌شود.
 */
export const SCALE = 10_000;
export const MAX_UNITS = 100_000_000_000; // ۱۰۰ میلیارد واحد

export class MoneyError extends Error {}

const INPUT_RE = /^-?\d{1,3}(?:,?\d{3})*(?:\.\d{1,4})?$|^-?\d+(?:\.\d{1,4})?$/;

/** ورودی کاربر (رشته، با ارقام لاتین یا فارسی و جداکننده هزارگان) → عدد صحیح مقیاس‌دار */
export function parseMoney(raw: unknown, field = 'مبلغ'): number {
  if (typeof raw === 'number') raw = String(raw);
  if (typeof raw !== 'string') throw new MoneyError(`${field} لازم است.`);
  let s = raw.trim();
  if (!s) throw new MoneyError(`${field} لازم است.`);
  s = toLatinDigits(s).replace(/\u066B/g, '.').replace(/\u066C/g, '').replace(/[\s\u200c]/g, '');
  if (!INPUT_RE.test(s)) throw new MoneyError(`${field} عدد معتبر نیست (حداکثر ۴ رقم اعشار).`);
  s = s.replace(/,/g, '');
  const negative = s.startsWith('-');
  if (negative) s = s.slice(1);
  const [intPart = '0', fracPart = ''] = s.split('.');
  const intDigits = intPart.replace(/^0+(?=\d)/, '') || '0';
  if (intDigits.length > 12) throw new MoneyError(`${field} بسیار بزرگ است.`);
  const frac = (fracPart + '0000').slice(0, 4);
  const value = Number(intDigits) * SCALE + Number(frac);
  if (!Number.isSafeInteger(value)) throw new MoneyError(`${field} بسیار بزرگ است.`);
  if (value > MAX_UNITS * SCALE) throw new MoneyError(`${field} از سقف مجاز بزرگ‌تر است.`);
  if (value <= 0) throw new MoneyError(`${field} باید بزرگ‌تر از صفر باشد.`);
  return negative ? -value : value;
}

/** درصد به واحد پایه (یک صدم درصد = 1bp). ۰٫۵٪ → 50 */
export function parsePercentBp(raw: unknown, field = 'درصد'): number {
  if (typeof raw !== 'string' && typeof raw !== 'number') throw new MoneyError(`${field} لازم است.`);
  let s = toLatinDigits(String(raw)).trim().replace(/\s|\u200c/g, '').replace(/%|٪/g, '').replace(/\u066B/g, '.');
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) throw new MoneyError(`${field} باید عددی بین ۰ تا ۱۰۰ با حداکثر دو رقم اعشار باشد.`);
  const bp = Math.round(Number(s) * 100);
  if (!Number.isFinite(bp) || bp < 0 || bp > 10000) throw new MoneyError(`${field} باید بین ۰ تا ۱۰۰ باشد.`);
  return bp;
}

export function toLatinDigits(s: string): string {
  return s
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
}

/** نمایش مبلغ با حداکثر ۴ رقم اعشار، بدون صفرهای انتهایی و با جداکننده هزارگان */
export function formatMoney(value: number | string | null | undefined): string {
  if (value === null || value === undefined) return '—';
  const n = typeof value === 'string' ? Number(value) : value;
  if (!Number.isFinite(n)) return '—';
  const negative = n < 0;
  const abs = Math.abs(Math.trunc(n));
  const intPart = Math.floor(abs / SCALE);
  const frac = String(abs % SCALE).padStart(4, '0').replace(/0+$/, '');
  const grouped = String(intPart).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${negative ? '-' : ''}${grouped}${frac ? '.' + frac : ''}`;
}

/** مقدار مقیاس‌دار (INTEGER) → عدد اعشاری برای خروجی API و نمودار */
export function decimalValue(value: number): number {
  return Number(formatMoney(value).replace(/,/g, ''));
}

export function formatBp(bp: number | null | undefined): string {
  if (bp === null || bp === undefined) return '—';
  const whole = Math.trunc(bp / 100);
  const frac = String(bp % 100).padStart(2, '0').replace(/0+$/, '');
  return `${whole}${frac ? '.' + frac : ''}٪`;
}

/** تبدیل ریال/تومان برای نمایش کمکی؛ مقدار اصلی همیشه صریح نمایش داده می‌شود. */
export function rialTomanNote(quoteCode: string, price: number): string | null {
  if (quoteCode === 'IRR') {
    const toman = Math.round(price / 10);
    return `معادل ${formatMoney(toman)} تومان`;
  }
  if (quoteCode === 'IRT') {
    return `معادل ${formatMoney(price * 10)} ریال`;
  }
  return null;
}
