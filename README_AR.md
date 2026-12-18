# TikTok Live Discovery

## المتطلبات
- Windows 10/11
- Node.js 18 أو أحدث
- اتصال بالإنترنت

## التشغيل
1. فك ضغط الملف وافتح المجلد.
2. شغل `start.bat` (يثبت الحزم ومتصفح Chromium تلقائيا في أول مرة).
   أو يدويا:
   ```
   npm install
   npx playwright install chromium
   npm start
   ```
3. افتح `http://127.0.0.1:3000`.

## لماذا المتصفح الآلي؟
TikTok تبني صفحة الفئة بـJavaScript، فطلب HTTP المباشر يعيد صفحة فارغة (عنوان ونص فارغان وبلا بطاقات). لذلك يفتح الخادم الصفحة في Chromium، ينتظر ظهور البطاقات، يمرر الصفحة لتحميل المزيد، ثم يحلل HTML الناتج.

## نقاط الفحص
- `GET /health` — وضع التشغيل.
- `GET /tiktok/categories` — قائمة الفئات.
- `GET /tiktok/streams?category=fashion&minViewers=0&force=1` — البثوث.
- `GET /tiktok/source?category=fashion` — تشخيص HTML المستلم.
- `GET /tiktok/screenshot?category=fashion` — لقطة شاشة لما يراه المتصفح (لمعرفة هل ظهرت صفحة تحقق أو تسجيل دخول).
- `GET /tiktok/live?username=example` — بيانات تشغيل بث حساب محدد.

## إذا ظهرت 0 بطاقات
1. افتح `/tiktok/screenshot?category=fashion` وشاهد الصورة (تحقق CAPTCHA؟ طلب تسجيل دخول؟ حجب حسب المنطقة؟).
2. إن طلبت TikTok تسجيل الدخول: ضع `PW_HEADLESS=0` في `.env`، شغل الخادم، سجل الدخول في نافذة المتصفح التي تفتح، ثم أعد `PW_HEADLESS=1`. تبقى الجلسة محفوظة في `.browser-profile`.
3. افتح `/tiktok/source?category=fashion` وأرسل حقل `diagnostics`.

## إعدادات اختيارية (`.env`)
انسخ `.env.example` إلى `.env`:
```env
PORT=3000
HOST=127.0.0.1
CACHE_TTL_MS=45000
MAX_STREAMS=250
FETCH_MODE=browser
PW_HEADLESS=1
```
