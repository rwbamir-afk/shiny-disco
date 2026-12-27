# سرور چندنفره پیکسل امپایر ۴٫۰ — راهنمای اجرا و استقرار

سرور **کاملاً اختیاری** است. بازی `index.html` بدون هیچ سروری (میزبانی استاتیک مثل GitHub Pages یا باز کردن مستقیم فایل) کامل کار می‌کند و همه سیستم‌های نسخه‌های ۱ تا ۴ را دارد. اگر سرور را اجرا کنید، بازی به‌صورت خودکار وارد حالت **آنلاین** می‌شود و این قابلیت‌ها اضافه می‌شوند:

- مالکیت واقعی و مشترک قطعه‌های زمین میان بازیکنان (با بررسی تعارض و مجاورت)
- دیدن امپراتوری بازیکنان دیگر روی همان نقشه با رنگ و نام خودشان
- جدول افتخار واقعی (کنار ۱۲ امپراتوری NPC)
- چت جهانی
- حمله ناهم‌زمان PvP (تصرف زمین مرزی حریف) + صندوق اعلان
- **اژدهای کهن** با نوار جان مشترک میان همه بازیکنان آنلاین
- جریان زنده رویدادها با SSE (و پولینگ جایگزین)

سرور **هیچ وابستگی npm ندارد**؛ فقط خود Node.js (نسخه ۱۸ یا بالاتر) لازم است.

---

## ۱) اجرای سریع محلی

```bash
cd server
BOT_TOKEN= node server.mjs            # بدون توکن ربات => حالت مهمان/توسعه فعال است
# یا با توکن ربات تلگرام (اعتبارسنجی واقعی initData):
BOT_TOKEN=123456:ABC-DEF... node server.mjs
```

خروجی:

```
Pixel Empire server 4.0.0 listening on http://0.0.0.0:8787
  static dir : /.../files
  data file  : /.../server/data.json
  telegram   : no BOT_TOKEN -> guest/dev auth only
  guests     : allowed
```

سپس در مرورگر باز کنید: `http://localhost:8787/` — بازی از همان آدرس سرو می‌شود، `/api/health` را می‌بیند و خودکار به حالت «آنلاین» می‌رود (نشانگر سبز «آنلاین» در نوار زیر منابع).

وقتی سرور خودش `index.html` را سرو می‌کند، یک خط کوچک (`window.__PIXEL_EMPIRE_SERVER__`) پیش از `</head>` به صفحه تزریق می‌کند تا بازی خودکار به همان مبدأ وصل شود؛ روی میزبان‌های استاتیک این خط وجود ندارد و بازی بدون هیچ درخواست اضافه‌ای آفلاین می‌ماند (بدون خطای ۴۰۴ در کنسول).

اگر بازی را جای دیگری میزبانی می‌کنید (مثلاً GitHub Pages) و سرور روی دامنه دیگری است، آدرس سرور را با پارامتر `?server=` بدهید:

```
https://username.github.io/pixel-empire/?server=https://api.example.com
```

در خود بازی هم می‌توانید از دکمه «آنلاین/آفلاین» (نوار زیر منابع) → تب «وضعیت» آدرس سرور را وارد و اتصال را روشن/خاموش کنید. تنظیم در همان دستگاه ذخیره می‌شود.

---

## ۲) متغیرهای محیطی

| متغیر | پیش‌فرض | توضیح |
|---|---|---|
| `PORT` | `8787` | پورت گوش‌دادن |
| `HOST` | `0.0.0.0` | آدرس گوش‌دادن |
| `BOT_TOKEN` | خالی | توکن ربات از BotFather. اگر تنظیم شود، `initData` تلگرام با HMAC-SHA256 اعتبارسنجی می‌شود (کلید `HMAC("WebAppData", BOT_TOKEN)` و مقایسه زمان‌ثابت + بررسی تازگی ۲۴ ساعته) |
| `ALLOW_GUESTS` | اگر `BOT_TOKEN` نباشد `1`، وگرنه `0` | اجازه ورود مهمان/توسعه (برای تست مرورگری بدون تلگرام). در محیط عمومی با توکن ربات، `0` بگذارید تا فقط کاربران تلگرام وارد شوند |
| `STATIC_DIR` | پوشه والد سرور (`files/`) | پوشه‌ای که `index.html` و مستندات از آن سرو می‌شوند |
| `DATA_FILE` | `server/data.json` | فایل ذخیره‌سازی JSON (نوشتن اتمیک با `rename`) |
| `DRAGON_HP` | `2400` | جان اولیه اژدها (هر بار کشته شدن ×۱٫۲۵ و سطح +۱) |
| `DRAGON_RESPAWN` | `60` | ثانیه تا احیای دوباره اژدها |

نمونه اجرا روی سرور واقعی:

```bash
PORT=8787 BOT_TOKEN='123456:ABC...' ALLOW_GUESTS=0 DATA_FILE=/var/lib/pixel-empire/data.json \
  STATIC_DIR=/var/www/pixel-empire node server.mjs
```

---

## ۳) API (خلاصه)

همه پاسخ‌ها JSON با CORS باز (`Access-Control-Allow-Origin: *`) هستند. احراز هویت با هدر `Authorization: Bearer <token>` یا `?token=` یا فیلد `token` در بدنه.

| متد | مسیر | توضیح |
|---|---|---|
| GET | `/api/health` | وضعیت سرور، تعداد بازیکن/آنلاین، وضعیت اژدها (برای تشخیص خودکار کلاینت) |
| POST | `/api/auth` | `{ initData }` (تلگرام) یا `{ devId, name }` (مهمان در حالت توسعه) → `{ token, player, mode }` |
| GET | `/api/world` | همه بازیکنان با زمین‌ها، قدرت، رنگ، عنوان + اژدها |
| POST | `/api/sync` | `{ plots[], home, name, color, title, power, defense, level }` — همگام‌سازی قلمرو؛ زمین‌های تازه باید مجاور قلمرو فعلی باشند و نباید مالک دیگری داشته باشند؛ پاسخ: `{ accepted[], rejected[{plot,reason,owner}] }` |
| POST | `/api/claim` | `{ plot, ... }` — خرید یک قطعه با همان قواعد؛ رد شدن با `reason: taken | not-adjacent | too-many` |
| GET | `/api/leaderboard` | رتبه‌بندی واقعی بر اساس قدرت |
| GET/POST | `/api/chat` | خواندن (`?since=seq`) و ارسال پیام (حداکثر ۱۸۰ کاراکتر، ۱ پیام در ۱٫۵ ثانیه) |
| GET | `/api/events?since=seq` | اعلان‌های شخصی (حمله به تو / دفاع موفق / رویدادهای جهانی) |
| POST | `/api/attack` | `{ targetId, plot }` — حمله به زمین مرزی حریف؛ نتیجه با قدرت حمله/دفاع و شانس مشخص می‌شود؛ برد = انتقال زمین، باخت = فقط اعلان |
| GET | `/api/dragon` | وضعیت اژدهای کهن مشترک + رتبه‌بندی آسیب |
| POST | `/api/dragon/attack` | `{ dmg }` — ضربه به اژدها (۲٫۵ ثانیه فاصله)؛ کشته شدن = سطح بالاتر و احیای بعد از ۶۰ ثانیه |
| GET | `/api/stream` | جریان SSE: `hello`, `world`, `chat`, `event` (هر ۲۰ ثانیه heartbeat) |
| GET | `/api/league` | جدول لیگ فصل جاری (`rows`: نام، امتیاز، رنگ) و شمارهٔ فصل |
| POST | `/api/league/report` | `{ win, pts }` — ثبت نتیجهٔ نبرد رتبه‌بندی/جنگ بزرگ و افزودن امتیاز لیگ بازیکن |
| GET | `/api/raid?code=...` | وضعیت اتاق رِید (باس، جان، اعضا، گزارش) |
| POST | `/api/raid/create` | `{ boss, size, name }` — ساخت اتاق رِید ۴ تا ۸ نفره؛ پاسخ شامل `code` دعوت |
| POST | `/api/raid/join` | `{ code, name }` — پیوستن به رِید با کد دعوت |
| POST | `/api/raid/attack` | `{ code, role, dmg }` — ضربهٔ نقش (سپر/کمان/سواره) به باس؛ راند در گزارش ثبت و برای اعضا پخش می‌شود |
| POST | `/api/raid/leave` | `{ code }` — ترک رِید |

قواعد ضدتقلب سرور: زمین‌های تازه فقط اگر مجاور قلمرو فعلی بازیکن باشند پذیرفته می‌شوند؛ زمین مالک‌دار به دیگری داده نمی‌شود؛ سقف ۶۰۰ زمین برای هر بازیکن؛ طول نام/پیام و رنگ/عددها اعتبارسنجی می‌شوند؛ محدودیت نرخ برای چت، حمله و ضربه به اژدها.

---

## ۴) استقرار

### VPS (ساده‌ترین و مطمئن‌ترین)
```bash
# Node 18+ نصب باشد
mkdir -p /var/www/pixel-empire /var/lib/pixel-empire
cp -r files/* /var/www/pixel-empire/          # index.html + server/
cd /var/www/pixel-empire/server
BOT_TOKEN='...' ALLOW_GUESTS=0 DATA_FILE=/var/lib/pixel-empire/data.json \
  STATIC_DIR=/var/www/pixel-empire nohup node server.mjs > /var/log/pixel-empire.log 2>&1 &
```
پشت nginx (با HTTPS اجباری برای تلگرام):
```nginx
server {
  listen 443 ssl;
  server_name game.example.com;
  location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Connection '';
    proxy_buffering off;          # لازم برای SSE
    proxy_read_timeout 1h;
  }
}
```
یا با systemd (`ExecStart=/usr/bin/node /var/www/pixel-empire/server/server.mjs`, `Environment=BOT_TOKEN=...`) تا بعد از ری‌استارت بالا بیاید. پشتیبان‌گیری = کپی فایل `data.json`.

### Fly.io
- یک `Dockerfile` ساده (`FROM node:20-alpine`, `COPY files /app`, `CMD ["node","/app/server/server.mjs"]`) یا `fly launch` با همان ایمیج.
- `fly secrets set BOT_TOKEN=... ALLOW_GUESTS=0`
- یک Volume برای `/data` بسازید و `DATA_FILE=/data/data.json` بگذارید (چون فایل‌سیستم کانتینر موقتی است).
- در `fly.toml`: `[http_service] internal_port = 8787`, `force_https = true`.

### Railway
- پروژه را از ریپو وصل کنید؛ Root Directory را `files/server` و Start Command را `node server.mjs` بگذارید.
- Variables: `BOT_TOKEN`, `ALLOW_GUESTS=0`, `STATIC_DIR=/app/..` (یا مسیر مطابق ساختار ریپو)، `PORT` را Railway خودش می‌دهد.
- برای ماندگاری `data.json` یک Volume به مسیر `DATA_FILE` وصل کنید.

### Cloudflare (نکته مهم)
Cloudflare Workers نمی‌تواند پروسه Node با فایل‌سیستم و SSE طولانی اجرا کند؛ پس **دو گزینه** دارید:
1. (پیشنهادی) خودِ `index.html` را روی Cloudflare Pages (استاتیک) بگذارید و سرور Node را روی VPS/Fly/Railway اجرا کنید؛ سپس آدرس Pages را در BotFather ثبت کنید و در بازی `?server=https://api.example.com` بدهید (CORS باز است).
2. یا کل استک (استاتیک + سرور) را روی یک VPS پشت Cloudflare Proxy ببرید (در تنظیمات Cloudflare برای مسیر `/api/stream` کش را خاموش و زمان‌بندی مناسب بگذارید).

---

## ۵) نکات امنیتی و محدودیت‌ها

- `BOT_TOKEN` را هرگز در کلاینت یا ریپوی عمومی نگذارید؛ فقط متغیر محیطی سرور است.
- بدون `BOT_TOKEN` سرور در حالت توسعه/مهمان است و هر کسی با هر `devId` وارد می‌شود؛ برای محیط عمومی توکن بگذارید و `ALLOW_GUESTS=0`.
- توکن‌های نشست در حافظه‌اند؛ با ری‌استارت سرور درخواست‌ها ۴۰۱ می‌شوند و کلاینت یک بار خودکار دوباره `/api/auth` می‌زند و درخواست را تکرار می‌کند (بدون از دست رفتن پیشرفت، چون پیشرفت اصلی در `localStorage` هر بازیکن است).
- هر بازیکن مهمان با شناسه دستگاه خود (`pixel_empire_guest_id` در localStorage) شناخته می‌شود و نقطه شروعش روی نقشه از همان شناسه مشتق می‌شود؛ پس دو مهمان هرگز روی یک قطعه شروع نمی‌کنند.
- محدودیت‌های نرخ: چت ۱٫۵ ثانیه، حمله ۸ ثانیه، ضربه به اژدها ۲٫۵ ثانیه، همگام‌سازی قلمرو بدون محدودیت (debounce سمت کلاینت).
- داده بازیکن (منابع، ساختمان‌ها، فصل و…) محلی است و سرور فقط مالکیت زمین، قدرت/دفاع اعلامی، چت، اعلان‌ها و اژدها را نگه می‌دارد. این معماری برای نسخه ۴ عمدی است تا میزبانی استاتیک و حالت آفلاین کامل باقی بماند؛ اقتصاد سمت سرور (ضدتقلب کامل) در نقشه راه نسخه‌های بعدی است.
- محدودیت‌ها: یک پروسه Node، ذخیره JSON (برای صدها بازیکن هم‌زمان کافی است؛ برای مقیاس بزرگ‌تر به دیتابیس و چند نمونه نیاز است).

---

## ۶) آزمون سرور

```bash
node work/test_server.mjs          # تست API با fetch (بدون مرورگر)
node work/test_net_multi.mjs       # دو مرورگر هم‌زمان: تعارض خرید، چت، جدول، حمله، اژدها
```

هر دو اسکریپت سرور را خودشان روی پورت و فایل داده موقت اجرا و در پایان پاک‌سازی می‌کنند.
