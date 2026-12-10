/** پیکربندی محیط. هیچ مقدار محرمانه‌ای در مخزن نگه‌داری نمی‌شود. */
export type Config = {
  port: number;
  appOrigin: string;
  dbPath: string;
  sessionTtlHours: number;
  signupPolicy: 'invite' | 'admin_approval';
  staleAfterMinutes: number;
  defaultDisplayCurrency: string;
  allowCrossCurrencyTransferRoutes: boolean;
  trustProxy: boolean;
  /** تعداد proxyهای مطمئن پشت سر هم؛ پرش درست در X-Forwarded-For از راست شمرده می‌شود */
  trustProxyHops: number;
  browserless: { token: string; endpoint: string; configured: boolean };
  sms: { url: string; apiKey: string; sender: string; configured: boolean };
  google: { clientId: string; clientSecret: string; redirectUri: string; configured: boolean };
  isTest: boolean;
};

function env(key: string, fallback = ''): string {
  const v = Bun.env[key];
  return v === undefined || v === null ? fallback : String(v);
}

function bool(key: string, fallback = false): boolean {
  const v = env(key);
  if (v === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

export function loadConfig(): Config {
  const smsUrl = env('SMS_PROVIDER_URL');
  const smsKey = env('SMS_API_KEY');
  const googleId = env('GOOGLE_CLIENT_ID');
  const googleSecret = env('GOOGLE_CLIENT_SECRET');
  const browserlessToken = env('BROWSERLESS_TOKEN');
  const appOrigin = env('APP_ORIGIN', `http://127.0.0.1:${env('PORT', '3000')}`);
  return {
    port: Number(env('PORT', '3000')),
    appOrigin,
    dbPath: env('DB_PATH', './data/khalij.sqlite'),
    sessionTtlHours: Number(env('SESSION_TTL_HOURS', '12')),
    signupPolicy: (env('SIGNUP_POLICY', 'invite') as Config['signupPolicy']),
    staleAfterMinutes: Number(env('STALE_AFTER_MINUTES', '1440')),
    defaultDisplayCurrency: env('DEFAULT_DISPLAY_CURRENCY', 'تومان'),
    allowCrossCurrencyTransferRoutes: bool('ALLOW_CROSS_CURRENCY_TRANSFER_ROUTES', false),
    trustProxy: bool('TRUST_PROXY', false),
    trustProxyHops: Math.min(10, Math.max(1, Number(env('TRUST_PROXY_HOPS', '1')) || 1)),
    browserless: {
      token: browserlessToken,
      endpoint: env('BROWSERLESS_ENDPOINT', 'wss://production-sfo.browserless.io'),
      configured: Boolean(browserlessToken),
    },
    sms: { url: smsUrl, apiKey: smsKey, sender: env('SMS_SENDER'), configured: Boolean(smsUrl && smsKey) },
    google: {
      clientId: googleId,
      clientSecret: googleSecret,
      redirectUri: env('GOOGLE_REDIRECT_URI', `${appOrigin}/login/google/callback`),
      configured: Boolean(googleId && googleSecret),
    },
    isTest: env('NODE_ENV') === 'test' || env('BUN_ENV') === 'test',
  };
}

export const config: Config = loadConfig();

/**
 * نشانی اتصال CDP به مرورگر مدیریت‌شده Browserless.
 * توکن فقط در زمان اجرا به نشانی افزوده می‌شود و نباید چاپ شود.
 */
export function browserlessConnectionUrl(browserless: Config['browserless']): string {
  const url = new URL(browserless.endpoint);
  url.searchParams.set('token', browserless.token);
  return url.toString();
}
