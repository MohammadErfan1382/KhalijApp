import { describe, expect, test, beforeEach } from 'bun:test';
import { seededDatabase, login, Client, ids, auditActions } from './helpers';
import { db } from '../src/db';
import { config } from '../src/config';

beforeEach(async () => {
  await seededDatabase();
});

function extractOtp(html: string): string {
  const code = html.match(/کد شما <b class="num">(\d{6})<\/b>/)?.[1];
  if (!code) throw new Error('OTP simulator code not found in page');
  return code;
}

describe('حساب‌ها و ورود', () => {
  test('ورود با نام کاربری و رمز عبور', async () => {
    const client = await login('admin', 'Admin@12345');
    const home = await client.get('/');
    expect(home.status).toBe(200);
    expect(home.text).toContain('ادمین سامانه');

    const me = await client.get('/api/me');
    expect(me.status).toBe(200);
    const data = JSON.parse(me.text);
    expect(data.roles).toContain('admin');
    expect(data.permissions).toContain('admin.manage');
  });

  test('رمز نادرست اجازه ورود نمی‌دهد و رویداد ثبت می‌شود', async () => {
    const client = new Client();
    await client.get('/login');
    const res = await client.post('/login', { username: 'admin', password: 'wrong-password' });
    expect(res.status).toBe(200);
    expect(res.text).toContain('نادرست');
    expect(auditActions()).toContain('auth.login_failed');
  });

  test('پنج شکست پیاپی ورود، ورود با رمز صحیح را موقتاً قفل می‌کند', async () => {
    const client = new Client();
    await client.get('/login');
    for (let i = 0; i < 4; i += 1) {
      const res = await client.post('/login', { username: 'admin', password: 'wrong-password' });
      expect(res.text).toContain('نادرست');
    }
    const fifth = await client.post('/login', { username: 'admin', password: 'wrong-password' });
    expect(fifth.text).toContain('بیش از حد مجاز');

    const correct = await client.post('/login', { username: 'admin', password: 'Admin@12345' });
    expect(correct.status).toBe(200);
    expect(correct.text).toContain('بیش از حد مجاز');
    expect((await client.get('/api/me')).status).toBe(303);
    expect(auditActions()).toContain('auth.login_blocked');
  });

  test('قفل بر پایهٔ نام کاربری است و کاربر دیگر از همان IP قفل نمی‌شود', async () => {
    const attacker = new Client();
    attacker.remoteIp = '203.0.113.9';
    await attacker.get('/login');
    for (let i = 0; i < 5; i += 1) {
      await attacker.post('/login', { username: 'admin', password: 'wrong-password' });
    }

    const other = new Client();
    other.remoteIp = '203.0.113.9';
    await other.get('/login');
    const ok = await other.post('/login', { username: 'operator', password: 'Operator@12345' });
    expect(ok.status).toBe(303);
  });

  test('شکست‌های پیاپی از یک IP، ورود هر کاربری را از آن IP قفل می‌کند', async () => {
    const attacker = new Client();
    attacker.remoteIp = '198.51.100.7';
    await attacker.get('/login');
    for (let i = 0; i < 20; i += 1) {
      await attacker.post('/login', { username: `ghost${i}`, password: 'wrong-password' });
    }

    const victim = new Client();
    victim.remoteIp = '198.51.100.7';
    await victim.get('/login');
    const blocked = await victim.post('/login', { username: 'admin', password: 'Admin@12345' });
    expect(blocked.status).toBe(200);
    expect(blocked.text).toContain('بیش از حد مجاز');
    expect((await victim.get('/api/me')).status).toBe(303);

    const elsewhere = new Client();
    elsewhere.remoteIp = '192.0.2.55';
    await elsewhere.get('/login');
    const ok = await elsewhere.post('/login', { username: 'admin', password: 'Admin@12345' });
    expect(ok.status).toBe(303);
  });

  test('آدرس‌های loopback دامنهٔ قفل IP نمی‌سازند (حالت پشت reverse proxy)', async () => {
    const attacker = new Client();
    attacker.remoteIp = '127.0.0.1';
    await attacker.get('/login');
    for (let i = 0; i < 20; i += 1) {
      await attacker.post('/login', { username: `ghost${i}`, password: 'wrong-password' });
    }

    const overIpv4Loopback = new Client();
    overIpv4Loopback.remoteIp = '127.0.0.1';
    await overIpv4Loopback.get('/login');
    const admin = await overIpv4Loopback.post('/login', { username: 'admin', password: 'Admin@12345' });
    expect(admin.status).toBe(303);

    const overIpv6Loopback = new Client();
    overIpv6Loopback.remoteIp = '::1';
    await overIpv6Loopback.get('/login');
    expect((await overIpv6Loopback.post('/login', { username: 'operator', password: 'Operator@12345' })).status).toBe(303);

    const unknownAddress = new Client();
    await unknownAddress.get('/login');
    expect((await unknownAddress.post('/login', { username: 'viewer', password: 'Viewer@12345' })).status).toBe(303);
  });

  test('با TRUST_PROXY، IP مؤثر از آخرین پرش proxy گرفته می‌شود نه مقدار جعلی اول', async () => {
    const before = config.trustProxy;
    config.trustProxy = true;
    try {
      const attacker = new Client();
      attacker.remoteIp = '127.0.0.1';
      await attacker.get('/login');
      for (let i = 0; i < 20; i += 1) {
        // بخش اول را مهاجم نوشته؛ بخش آخر را proxy مطمئن افزوده است
        attacker.forwardedFor = `10.0.0.${i}, 198.51.100.30`;
        await attacker.post('/login', { username: `ghost${i}`, password: 'wrong-password' });
      }

      const sameRealIp = new Client();
      sameRealIp.remoteIp = '127.0.0.1';
      sameRealIp.forwardedFor = '203.0.113.1, 198.51.100.30';
      await sameRealIp.get('/login');
      const blocked = await sameRealIp.post('/login', { username: 'admin', password: 'Admin@12345' });
      expect(blocked.status).toBe(200);
      expect(blocked.text).toContain('بیش از حد مجاز');

      const otherRealIp = new Client();
      otherRealIp.remoteIp = '127.0.0.1';
      otherRealIp.forwardedFor = '198.51.100.30, 192.0.2.55';
      await otherRealIp.get('/login');
      expect((await otherRealIp.post('/login', { username: 'admin', password: 'Admin@12345' })).status).toBe(303);
    } finally {
      config.trustProxy = before;
    }
  });

  test('با دو proxy پشت سر هم، TRUST_PROXY_HOPS=2 دامنهٔ قفل را جدا نگه می‌دارد', async () => {
    const beforeProxy = config.trustProxy;
    const beforeHops = config.trustProxyHops;
    config.trustProxy = true;
    config.trustProxyHops = 2;
    try {
      const attacker = new Client();
      attacker.remoteIp = '127.0.0.1';
      await attacker.get('/login');
      for (let i = 0; i < 20; i += 1) {
        // قالب زنجیره: مقدار جعلی کاربر، IP واقعی کاربر، آدرس proxy اول
        attacker.forwardedFor = `10.0.0.${i}, 198.51.100.30, 172.16.0.5`;
        await attacker.post('/login', { username: `ghost${i}`, password: 'wrong-password' });
      }

      const sameRealIp = new Client();
      sameRealIp.remoteIp = '127.0.0.1';
      sameRealIp.forwardedFor = '203.0.113.9, 198.51.100.30, 172.16.0.5';
      await sameRealIp.get('/login');
      const blocked = await sameRealIp.post('/login', { username: 'admin', password: 'Admin@12345' });
      expect(blocked.status).toBe(200);
      expect(blocked.text).toContain('بیش از حد مجاز');

      const otherRealIp = new Client();
      otherRealIp.remoteIp = '127.0.0.1';
      otherRealIp.forwardedFor = '203.0.113.9, 192.0.2.55, 172.16.0.5';
      await otherRealIp.get('/login');
      expect((await otherRealIp.post('/login', { username: 'admin', password: 'Admin@12345' })).status).toBe(303);
    } finally {
      config.trustProxy = beforeProxy;
      config.trustProxyHops = beforeHops;
    }
  });

  test('زنجیرهٔ X-Forwarded-For کوتاه‌تر از TRUST_PROXY_HOPS، دامنهٔ قفل از مقدار جعلی نمی‌سازد', async () => {
    const beforeProxy = config.trustProxy;
    const beforeHops = config.trustProxyHops;
    config.trustProxy = true;
    config.trustProxyHops = 2;
    try {
      const attacker = new Client();
      attacker.remoteIp = '198.51.100.40';
      await attacker.get('/login');
      for (let i = 0; i < 20; i += 1) {
        // زنجیره یک پرش دارد و از دو پرش مطمئن کوتاه‌تر است؛ این مقدار را خود کاربر نوشته
        attacker.forwardedFor = '192.0.2.55';
        await attacker.post('/login', { username: `ghost${i}`, password: 'wrong-password' });
      }

      // همان IP اتصال با سرآیند دیگری هم قفل است
      const samePeer = new Client();
      samePeer.remoteIp = '198.51.100.40';
      samePeer.forwardedFor = '203.0.113.9';
      await samePeer.get('/login');
      const blocked = await samePeer.post('/login', { username: 'admin', password: 'Admin@12345' });
      expect(blocked.status).toBe(200);
      expect(blocked.text).toContain('بیش از حد مجاز');

      // IP اتصال دیگر که همان مقدار جعلی را می‌فرستد، قفل نشده است
      const spoofedValue = new Client();
      spoofedValue.remoteIp = '192.0.2.55';
      spoofedValue.forwardedFor = '192.0.2.55';
      await spoofedValue.get('/login');
      expect((await spoofedValue.post('/login', { username: 'admin', password: 'Admin@12345' })).status).toBe(303);

      // کاربر دیگری با IP اتصال متفاوت هم آزاد است
      const otherPeer = new Client();
      otherPeer.remoteIp = '192.0.2.77';
      otherPeer.forwardedFor = '192.0.2.55';
      await otherPeer.get('/login');
      expect((await otherPeer.post('/login', { username: 'operator', password: 'Operator@12345' })).status).toBe(303);
    } finally {
      config.trustProxy = beforeProxy;
      config.trustProxyHops = beforeHops;
    }
  });

  test('پشت proxy با TLS، X-Forwarded-Proto کوکی نشست را Secure می‌کند', async () => {
    const before = config.trustProxy;
    config.trustProxy = true;
    try {
      // TLS در proxy تمام می‌شود؛ برنامه درخواست http می‌بیند و پروتکل اصلی از سرآیند می‌آید
      const viaTls = new Client();
      viaTls.remoteIp = '196.51.100.10';
      viaTls.forwardedProto = 'https';
      await viaTls.get('/login');
      const res = await viaTls.post('/login', { username: 'admin', password: 'Admin@12345' });
      expect(res.status).toBe(303);
      expect(res.headers.getSetCookie().join(';')).toContain('Secure');

      // فقط آخرین پرش ملاک است؛ مقدار جعلی اول کارساز نیست
      const spoofed = new Client();
      spoofed.remoteIp = '196.51.100.11';
      spoofed.forwardedProto = 'https, http';
      await spoofed.get('/login');
      const plain = await spoofed.post('/login', { username: 'operator', password: 'Operator@12345' });
      expect(plain.status).toBe(303);
      expect(plain.headers.getSetCookie().join(';')).not.toContain('Secure');
    } finally {
      config.trustProxy = before;
    }
  });

  test('بدون TRUST_PROXY، X-Forwarded-Proto کوکی نشست را Secure نمی‌کند', async () => {
    const before = config.trustProxy;
    config.trustProxy = false;
    try {
      const spoofed = new Client();
      spoofed.remoteIp = '196.51.100.12';
      spoofed.forwardedProto = 'https';
      await spoofed.get('/login');
      const res = await spoofed.post('/login', { username: 'viewer', password: 'Viewer@12345' });
      expect(res.status).toBe(303);
      expect(res.headers.getSetCookie().join(';')).not.toContain('Secure');
    } finally {
      config.trustProxy = before;
    }
  });

  test('X-Forwarded-For جعلی دامنهٔ قفل IP را عوض نمی‌کند', async () => {
    const attacker = new Client();
    attacker.remoteIp = '198.51.100.30';
    await attacker.get('/login');
    for (let i = 0; i < 20; i += 1) {
      attacker.forwardedFor = `10.0.0.${i}`;
      await attacker.post('/login', { username: `ghost${i}`, password: 'wrong-password' });
    }

    const sameIpNewHeader = new Client();
    sameIpNewHeader.remoteIp = '198.51.100.30';
    sameIpNewHeader.forwardedFor = '10.9.9.9';
    await sameIpNewHeader.get('/login');
    const blocked = await sameIpNewHeader.post('/login', { username: 'admin', password: 'Admin@12345' });
    expect(blocked.status).toBe(200);
    expect(blocked.text).toContain('بیش از حد مجاز');

    const otherIpSpoofed = new Client();
    otherIpSpoofed.remoteIp = '192.0.2.77';
    otherIpSpoofed.forwardedFor = '198.51.100.30';
    await otherIpSpoofed.get('/login');
    const ok = await otherIpSpoofed.post('/login', { username: 'admin', password: 'Admin@12345' });
    expect(ok.status).toBe(303);
  });

  test('تلاش‌های تکراری در حالت قفل، جدول حسابرسی را پر نمی‌کنند', async () => {
    const client = new Client();
    client.remoteIp = '203.0.113.44';
    await client.get('/login');
    for (let i = 0; i < 5; i += 1) {
      await client.post('/login', { username: 'admin', password: 'wrong-password' });
    }
    for (let i = 0; i < 10; i += 1) {
      await client.post('/login', { username: 'admin', password: 'Admin@12345' });
    }
    const blocked = auditActions().filter((a) => a === 'auth.login_blocked');
    expect(blocked.length).toBe(1);
  });

  test('ورود با موبایل و کد یک‌بارمصرف با دعوت‌نامه (شبیه‌ساز پیامک)', async () => {
    const admin = await login('admin', 'Admin@12345');
    const invite = await admin.postFollow('/admin/invitations', {
      mobile: '+989121234567',
      email: '',
      role_code: 'viewer_internal',
    });
    expect(invite.status).toBe(200);

    const client = new Client();
    await client.get('/login');
    const otpPage = await client.post('/login/mobile/request', { mobile: '+989121234567' });
    expect(otpPage.status).toBe(200);
    const code = extractOtp(otpPage.text);
    const verified = await client.post('/login/mobile/verify', { mobile: '+989121234567', code });
    expect(verified.status).toBe(303);
    const me = await client.get('/api/me');
    expect(me.status).toBe(200);
    expect(JSON.parse(me.text).roles).toContain('viewer_internal');

    const user = db()
      .query<{ status: string }, [string]>('SELECT status FROM app_user WHERE mobile = ?')
      .get('+989121234567');
    expect(user?.status).toBe('active');
    expect(db().query<{ status: string }, []>('SELECT status FROM invitation').get()?.status).toBe('accepted');
  });

  test('حساب جدید بدون دعوت در انتظار تأیید ادمین می‌ماند و سپس فعال می‌شود', async () => {
    const client = new Client();
    await client.get('/login');
    const first = await client.post('/login/mobile/request', { mobile: '+989129999999' });
    const code = extractOtp(first.text);
    const denied = await client.post('/login/mobile/verify', { mobile: '+989129999999', code });
    expect(denied.status).toBe(200);
    expect(denied.text).toContain('انتظار تأیید');

    const pendingUser = db()
      .query<{ id: number; status: string }, [string]>('SELECT id, status FROM app_user WHERE mobile = ?')
      .get('+989129999999')!;
    expect(pendingUser.status).toBe('pending');

    const admin = await login('admin', 'Admin@12345');
    const activated = await admin.postFollow(`/admin/users/${pendingUser.id}/status`, { action: 'activate' });
    expect(activated.status).toBe(200);

    const second = await client.post('/login/mobile/request', { mobile: '+989129999999' });
    const code2 = extractOtp(second.text);
    const ok = await client.post('/login/mobile/verify', { mobile: '+989129999999', code: code2 });
    expect(ok.status).toBe(303);
    expect((await client.get('/api/me')).status).toBe(200);
  });

  test('درخواست پیاپی کد برای یک شماره محدود می‌شود', async () => {
    const client = new Client();
    client.remoteIp = '198.51.100.71';
    await client.get('/login');
    for (let i = 0; i < 3; i += 1) {
      const ok = await client.post('/login/mobile/request', { mobile: '+989121110001' });
      expect(ok.status).toBe(200);
      expect(extractOtp(ok.text)).toMatch(/^\d{6}$/);
    }
    const blocked = await client.post('/login/mobile/request', { mobile: '+989121110001' });
    expect(blocked.status).toBe(200);
    expect(blocked.text).toContain('برای این شماره بیش از حد مجاز');

    // همان IP برای شمارهٔ دیگر هنوز می‌تواند کد بگیرد
    const otherMobile = await client.post('/login/mobile/request', { mobile: '+989121110002' });
    expect(extractOtp(otherMobile.text)).toMatch(/^\d{6}$/);
  });

  test('درخواست کد از یک IP برای شماره‌های مختلف محدود می‌شود', async () => {
    const client = new Client();
    client.remoteIp = '198.51.100.72';
    await client.get('/login');
    for (let i = 0; i < 10; i += 1) {
      const ok = await client.post('/login/mobile/request', { mobile: `+9891212${String(10000 + i)}` });
      expect(ok.status).toBe(200);
      expect(extractOtp(ok.text)).toMatch(/^\d{6}$/);
    }
    const blocked = await client.post('/login/mobile/request', { mobile: '+989121390000' });
    expect(blocked.status).toBe(200);
    expect(blocked.text).toContain('برای این IP بیش از حد مجاز');

    // IP دیگر برای همان شماره آزاد است
    const otherIp = new Client();
    otherIp.remoteIp = '198.51.100.79';
    await otherIp.get('/login');
    expect(extractOtp((await otherIp.post('/login/mobile/request', { mobile: '+989121390000' })).text)).toMatch(/^\d{6}$/);
  });

  test('بررسی ناموفق کد برای یک شماره محدود می‌شود', async () => {
    const client = new Client();
    client.remoteIp = '198.51.100.73';
    await client.get('/login');
    const mobile = '+989121120001';
    // هر کد ۵ تلاش دارد؛ با سه درخواست مجاز، ۱۰ شکست برای شماره پر می‌شود
    let lastFailure = await client.get('/login');
    for (let round = 0; round < 2; round += 1) {
      const page = await client.post('/login/mobile/request', { mobile });
      expect(extractOtp(page.text)).toMatch(/^\d{6}$/);
      for (let i = 0; i < 5; i += 1) {
        lastFailure = await client.post('/login/mobile/verify', { mobile, code: '000000' });
      }
    }
    // شکست دهم خودش سقف را پر می‌کند، اما هنوز «کد نادرست» است
    expect(lastFailure.status).toBe(200);
    expect(lastFailure.text).toContain('کد وارد شده صحیح نیست');
    expect(lastFailure.text).not.toContain('بیش از حد مجاز');
    expect(extractOtp((await client.post('/login/mobile/request', { mobile })).text)).toMatch(/^\d{6}$/);
    const blocked = await client.post('/login/mobile/verify', { mobile, code: '000000' });
    expect(blocked.status).toBe(200);
    expect(blocked.text).toContain('برای این شماره بیش از حد مجاز');

    // شمارهٔ دیگر از همان IP هنوز می‌تواند بررسی کند (سقف IP پر نشده)
    const other = '+989121120002';
    const page = await client.post('/login/mobile/request', { mobile: other });
    const code = extractOtp(page.text);
    expect((await client.post('/login/mobile/verify', { mobile: other, code })).status).toBe(200);
  });

  test('پنجرهٔ ۱۵ دقیقه‌ای محدودیت کد با گذشت زمان صفر می‌شود', async () => {
    const client = new Client();
    client.remoteIp = '198.51.100.75';
    await client.get('/login');
    const mobile = '+989121140001';
    // همان شمارشی که otpLimit می‌کند: رویدادهای همین پنجره برای همین شماره
    const windowFailures = () =>
      db()
        .query<{ c: number }, [string, string]>(
          `SELECT COUNT(*) AS c FROM audit_event
           WHERE action = 'auth.otp_failed' AND at >= ? AND json_extract(details, '$.mobile') = ?`,
        )
        .get(new Date(Date.now() - 15 * 60_000).toISOString(), mobile)?.c ?? 0;

    // دو کد و ده شکست: سقف شماره پر می‌شود
    for (let round = 0; round < 2; round += 1) {
      expect(extractOtp((await client.post('/login/mobile/request', { mobile })).text)).toMatch(/^\d{6}$/);
      for (let i = 0; i < 5; i += 1) {
        await client.post('/login/mobile/verify', { mobile, code: '000000' });
      }
    }
    expect(windowFailures()).toBe(10);
    const overLimit = await client.post('/login/mobile/verify', { mobile, code: '000000' });
    expect(overLimit.text).toContain('برای این شماره بیش از حد مجاز');

    // زمان رکوردهای همین شماره ۱۶ دقیقه عقب می‌رود تا از پنجره بیرون بروند
    db().run(
      `UPDATE audit_event SET at = strftime('%Y-%m-%dT%H:%M:%fZ', at, '-16 minutes')
       WHERE json_extract(details, '$.mobile') = ?`,
      [mobile],
    );
    expect(windowFailures()).toBe(0);

    // رکوردها پاک نشده‌اند؛ فقط دیگر در پنجره نیستند
    const kept = db()
      .query<{ c: number }, [string]>(
        `SELECT COUNT(*) AS c FROM audit_event WHERE action = 'auth.otp_failed' AND json_extract(details, '$.mobile') = ?`,
      )
      .get(mobile)?.c;
    expect(kept).toBe(10);

    // درخواست و بررسی دوباره آزاد است
    expect(extractOtp((await client.post('/login/mobile/request', { mobile })).text)).toMatch(/^\d{6}$/);
    const afterWindow = await client.post('/login/mobile/verify', { mobile, code: '000000' });
    expect(afterWindow.text).toContain('کد وارد شده صحیح نیست');
    expect(afterWindow.text).not.toContain('بیش از حد مجاز');

    // پنجرهٔ تازه هم دوباره تا سقف پر می‌شود
    for (let i = 0; i < 4; i += 1) {
      await client.post('/login/mobile/verify', { mobile, code: '000000' });
    }
    expect(extractOtp((await client.post('/login/mobile/request', { mobile })).text)).toMatch(/^\d{6}$/);
    for (let i = 0; i < 5; i += 1) {
      await client.post('/login/mobile/verify', { mobile, code: '000000' });
    }
    expect(windowFailures()).toBe(10);
    const blockedAgain = await client.post('/login/mobile/verify', { mobile, code: '000000' });
    expect(blockedAgain.text).toContain('برای این شماره بیش از حد مجاز');
  });

  test('پنجرهٔ ۱۵ دقیقه‌ای محدودیت کد از یک IP هم با گذشت زمان صفر می‌شود', async () => {
    const client = new Client();
    client.remoteIp = '198.51.100.76';
    await client.get('/login');
    const ip = '198.51.100.76';
    const ipFailures = () =>
      db()
        .query<{ c: number }, [string, string]>(
          `SELECT COUNT(*) AS c FROM audit_event WHERE action = 'auth.otp_failed' AND at >= ? AND ip = ?`,
        )
        .get(new Date(Date.now() - 15 * 60_000).toISOString(), ip)?.c ?? 0;
    const failTenTimes = async (mobile: string) => {
      for (let round = 0; round < 2; round += 1) {
        expect(extractOtp((await client.post('/login/mobile/request', { mobile })).text)).toMatch(/^\d{6}$/);
        for (let i = 0; i < 5; i += 1) {
          await client.post('/login/mobile/verify', { mobile, code: '000000' });
        }
      }
    };

    // دو شماره، هر یک ده شکست: سقف ۲۰ شکست برای IP پر می‌شود
    await failTenTimes('+989121140002');
    await failTenTimes('+989121140003');
    expect(ipFailures()).toBe(20);

    const third = '+989121140004';
    expect(extractOtp((await client.post('/login/mobile/request', { mobile: third })).text)).toMatch(/^\d{6}$/);
    const overLimit = await client.post('/login/mobile/verify', { mobile: third, code: '000000' });
    expect(overLimit.text).toContain('برای این IP بیش از حد مجاز');

    // زمان رکوردهای همین IP ۱۶ دقیقه عقب می‌رود تا از پنجره بیرون بروند
    db().run(
      `UPDATE audit_event SET at = strftime('%Y-%m-%dT%H:%M:%fZ', at, '-16 minutes') WHERE ip = ?`,
      [ip],
    );
    expect(ipFailures()).toBe(0);
    const kept = db()
      .query<{ c: number }, [string]>(`SELECT COUNT(*) AS c FROM audit_event WHERE action = 'auth.otp_failed' AND ip = ?`)
      .get(ip)?.c;
    expect(kept).toBe(20);

    // همان IP دوباره می‌تواند بررسی کند
    expect(extractOtp((await client.post('/login/mobile/request', { mobile: third })).text)).toMatch(/^\d{6}$/);
    const afterWindow = await client.post('/login/mobile/verify', { mobile: third, code: '000000' });
    expect(afterWindow.text).toContain('کد وارد شده صحیح نیست');
    expect(afterWindow.text).not.toContain('بیش از حد مجاز');
  });

  test('پنجرهٔ ۱۵ دقیقه‌ای سقف درخواست کد (شماره و IP) با گذشت زمان صفر می‌شود', async () => {
    const client = new Client();
    client.remoteIp = '198.51.100.77';
    await client.get('/login');
    const ip = '198.51.100.77';
    const mobile = '+989121150001';
    const requestCount = (where: string, value: string) =>
      db()
        .query<{ c: number }, [string, string]>(
          `SELECT COUNT(*) AS c FROM audit_event
           WHERE action = 'auth.otp_requested' AND at >= ? AND ${where} = ?`,
        )
        .get(new Date(Date.now() - 15 * 60_000).toISOString(), value)?.c ?? 0;
    const requestCode = async (target: string) => extractOtp((await client.post('/login/mobile/request', { mobile: target })).text);

    // سه درخواست برای یک شماره مجاز است و چهارمی محدود می‌شود
    for (let i = 0; i < 3; i += 1) expect(await requestCode(mobile)).toMatch(/^\d{6}$/);
    const mobileBlocked = await client.post('/login/mobile/request', { mobile });
    expect(mobileBlocked.text).toContain('برای این شماره بیش از حد مجاز');
    expect(requestCount('json_extract(details, \'$.mobile\')', mobile)).toBe(3);

    // با هفت درخواست دیگر برای شماره‌های تازه، سقف ۱۰ درخواست برای IP پر می‌شود
    for (let i = 0; i < 7; i += 1) {
      expect(await requestCode(`+98912115${String(10010 + i)}`)).toMatch(/^\d{6}$/);
    }
    expect(requestCount('ip', ip)).toBe(10);
    const ipBlocked = await client.post('/login/mobile/request', { mobile: '+989121150099' });
    expect(ipBlocked.text).toContain('برای این IP بیش از حد مجاز');

    // زمان رکوردهای همین IP ۱۶ دقیقه عقب می‌رود تا از پنجره بیرون بروند
    db().run(
      `UPDATE audit_event SET at = strftime('%Y-%m-%dT%H:%M:%fZ', at, '-16 minutes') WHERE ip = ?`,
      [ip],
    );
    expect(requestCount('ip', ip)).toBe(0);
    expect(requestCount('json_extract(details, \'$.mobile\')', mobile)).toBe(0);
    const kept = db()
      .query<{ c: number }, [string]>(`SELECT COUNT(*) AS c FROM audit_event WHERE action = 'auth.otp_requested' AND ip = ?`)
      .get(ip)?.c;
    expect(kept).toBe(10);

    // همان شماره و همان IP دوباره می‌توانند کد بگیرند
    expect(await requestCode(mobile)).toMatch(/^\d{6}$/);
    expect(await requestCode('+989121150098')).toMatch(/^\d{6}$/);
  });

  test('بررسی ناموفق کد از یک IP برای شماره‌های مختلف محدود می‌شود', async () => {
    const client = new Client();
    client.remoteIp = '198.51.100.74';
    await client.get('/login');
    for (let i = 0; i < 4; i += 1) {
      const mobile = `+9891213${String(10000 + i)}`;
      expect(extractOtp((await client.post('/login/mobile/request', { mobile })).text)).toMatch(/^\d{6}$/);
      for (let j = 0; j < 5; j += 1) {
        const failure = await client.post('/login/mobile/verify', { mobile, code: '000000' });
        // آخرین شکست بیستمی هنوز «کد نادرست» است؛ قفل از بررسی بعدی اعمال می‌شود
        if (i === 3 && j === 4) expect(failure.text).toContain('کد وارد شده صحیح نیست');
      }
    }
    const mobile = '+989121390099';
    expect(extractOtp((await client.post('/login/mobile/request', { mobile })).text)).toMatch(/^\d{6}$/);
    const blocked = await client.post('/login/mobile/verify', { mobile, code: '000000' });
    expect(blocked.status).toBe(200);
    expect(blocked.text).toContain('برای این IP بیش از حد مجاز');
  });

  test('ورود با گوگل (شبیه‌ساز) به همان حساب کاربر متصل می‌شود', async () => {
    const admin = await login('admin', 'Admin@12345');
    const created = await admin.postFollow('/admin/users', {
      full_name: 'کاربر گوگل',
      username: 'googleuser',
      password: 'Google@12345',
      mobile: '',
      email: 'googleuser@example.com',
      role_code: 'viewer_internal',
    });
    expect(created.status).toBe(200);

    const client = new Client();
    await client.get('/login');
    const res = await client.post('/login/google/simulate', { email: 'googleuser@example.com', name: 'کاربر گوگل' });
    expect(res.status).toBe(303);
    const me = await client.get('/api/me');
    expect(me.status).toBe(200);
    expect(JSON.parse(me.text).user.username).toBe('googleuser');

    const identities = db()
      .query<{ provider: string }, [number]>('SELECT provider FROM user_identity WHERE user_id = ? ORDER BY provider')
      .all(ids().user('googleuser')!)
      .map((r) => r.provider);
    expect(identities).toContain('password');
    expect(identities).toContain('google');
  });

  test('درخواست بدون توکن CSRF رد می‌شود', async () => {
    const client = new Client();
    await client.get('/login');
    const fd = new FormData();
    fd.set('username', 'admin');
    fd.set('password', 'Admin@12345');
    const res = await client.req('POST', '/login', fd);
    expect(res.status).toBe(403);
  });

  test('خروج از حساب نشست را باطل می‌کند', async () => {
    const client = await login('operator', 'Operator@12345');
    expect((await client.get('/api/me')).status).toBe(200);
    const out = await client.post('/logout', {});
    expect(out.status).toBe(303);
    const after = await client.get('/api/me');
    expect(after.status).toBe(303);
  });
});
