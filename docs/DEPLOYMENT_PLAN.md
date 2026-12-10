# خطة النشر والتشغيل الإنتاجي — Deployment Plan & Runbook

**المشروع:** نظام عيادات عافية للمساعد الصوتي (Afiya Clinics AI Voice Agent)  
**البيئات المدعومة:** Vercel (سحابي سريع) أو Docker + Nginx (استضافة خاصة متوافقة مع سيادة البيانات السعودية PDPL)

---

## 1. المتطلبات المسبقة قبل النشر (Pre-Deployment Checklist)

1. **قاعدة البيانات الحية (Supabase):**
   - **إلزامي قبل التشغيل:** أخذ نسخة احتياطية كاملة (`pg_dump` أو Supabase Backup) لأن التشفير وحذف المكرر تغييرات لا رجعة فيها.
   - **ترتيب التشغيل:** التأكد من وجود دوال التحقق الأساسية أولاً (`norm_phone`, `norm_digits`, `fmt_visit_date`, `fmt_visit_time` من `booking_validation.sql`) ثم تنفيذ حزمة التحصين [`docs/live_db_hardening_patch.sql`](./live_db_hardening_patch.sql) في محرر SQL لتفعيل:
     - الفهارس المركبة (`idx_tasks_specialty_status`, `idx_doctors_clinic_active`, `idx_doctors_specialty_active`, `idx_clinics_active_spec`, `idx_tasks_national_id`).
     - إزالة التكرار في `knowledge_base` وإضافة قيد التفرد `unique_knowledge_question_ar`.
     - تشفير كلمات مرور `admin_users` بـ `bcrypt`، إضافة قفل المحاولات (`failed_attempts`, `locked_until`)، إنشاء `admin_sessions`، وعزل الجداول الإدارية بـ RLS، وإغلاق سياسات `Allow full access` على `clinics` و `doctors`.
   - التحقق من استمرار عمل الدوال والمشغلات الحية (`fmt_visit_date`, `fmt_visit_time`, `norm_phone`, `norm_digits`, `tasks_validate_booking`, `trg_tasks_standardize_slot`, `book_appointment`).
   - تغيير كلمة مرور المدير الافتراضية فوراً بعد أول تسجيل دخول أو عبر SQL:
     ```sql
     UPDATE public.admin_users
     SET password = crypt('YOUR_STRONG_PASSWORD', gen_salt('bf'))
     WHERE email = 'admin@afiya.clinic';
     ```
2. **شهادة SSL وبروتوكول HTTPS (متطلب حرج للميكروفون):**
   - واجهة المتصفح `navigator.mediaDevices.getUserMedia` **تعمل فقط عبر HTTPS** (أو `localhost` أثناء التطوير).
   - يجب نشر كل من الواجهة الأمامية وخادم n8n على نطاقات محمية بشهادة SSL (`https://...`) مع تفعيل ترويسات CORS الصحيحة في n8n.
3. **متغيرات البيئة (Environment Variables):**
   نسخ القيم من `.env.example` وتعبئتها بالقيم الإنتاجية:
   - `VITE_SUPABASE_URL`
   - `VITE_SUPABASE_ANON_KEY`
   - `VITE_N8N_WEBHOOK_URL` (رابط الإنتاج الثابت `/webhook/voice-agent` وليس `/webhook-test/`)
   - `VITE_N8N_TEST_WEBHOOK_URL` (يُترك فارغاً في الإنتاج)

---

## 2. مسارات النشر المعتمدة (Deployment Options)

### الخيار الأول: النشر السحابي عبر Vercel (الأسرع)
تم تجهيز ملف `vercel.json` بإعادة توجيه المسارات (SPA Rewrites) وترويسات الأمان والتخزين المؤقت:
1. ربط المستودع بحساب Vercel (أو تنفيذ `npx vercel --prod`).
2. إضافة متغيرات البيئة الأربعة في **Project Settings -> Environment Variables**.
3. أمر البناء: `npm run build` ومجلد المخرجات: `dist`.

### الخيار الثاني: النشر بالحاويات Docker + Nginx (موصى به لاستضافة الرياض / PDPL)
تم تجهيز ملفات `Dockerfile` و `nginx.conf` و `.dockerignore`:

```bash
docker build \
  --build-arg VITE_SUPABASE_URL="https://YOUR_PROJECT.supabase.co" \
  --build-arg VITE_SUPABASE_ANON_KEY="YOUR_ANON_KEY" \
  --build-arg VITE_N8N_WEBHOOK_URL="https://n8n.yourdomain.com/webhook/voice-agent" \
  -t afiya-voice-agent:2.0 .

docker run -d -p 80:80 --name afiya-voice-web --restart unless-stopped afiya-voice-agent:2.0
```
- يشمل Nginx ضغط **Gzip**، وتخزيناً مؤقتاً لمدة سنة لملفات `/assets/*`، ودعماً كاملاً لمسارات React SPA عبر `try_files`.

---

## 3. إعداد خادم n8n للإنتاج
1. استخدام رابط الإنتاج الثابت (`/webhook/voice-agent`) وتفعيل الـ Workflow (Active).
2. داخل نود **HTTP Request** المرتبطة بدالة `rpc/book_appointment` في Supabase:
   - تفعيل **`Continue On Fail`** (أو `Never Error`) لالتقاط خطأ `23505 / 409` وتحويله لرد صوتي لطيف يطلب من المراجع اختيار وقت آخر بدلاً من إرجاع HTTP 500.
   - استخدام مفتاح `service_role` أو مفتاح موثوق في خادم n8n فقط (ولا يُستخدم `service_role` أبداً في الواجهة الأمامية).

---

## 4. اختبارات القبول بعد النشر (Post-Deployment Smoke Tests)
| الاختبار | النتيجة المتوقعة |
| :--- | :--- |
| فتح `/` من الجوال والمتصفح عبر HTTPS | تحميل حزمة الصوت فقط (`57.37 kB` JS) وعمل زر الميكروفون |
| محاولة قراءة `GET /rest/v1/admin_users` بمفتاح `anon` | مصفوفة فارغة / مرفوض بفضل RLS |
| محاولة قراءة `GET /rest/v1/doctors` بمفتاح `anon` | إرجاع الأطباء النشطين فقط (`is_active = true`) |
| إرسال حجزين متزامنين لنفس الطبيب والوقت | نجاح الحجز الأول ورفض الثاني بكود `23505` ورسالة واضحة بدون HTTP 500 |
| تسجيل الدخول في `/login` | تحقق مشفر عبر `rpc/authenticate_admin` والانتقال إلى `/dashboard` |
| اختبار حق الحذف في `/privacy` | حذف السجلات الفعلية من جدول `tasks` وتحديث اللوحة فوراً |

---

## 5. خطة التراجع (Rollback Procedure)
- **في الواجهة الأمامية:** التراجع الفوري إلى الإصدار السابق من لوحة Vercel (Instant Rollback) أو إعادة تشغيل صورة Docker السابقة (`afiya-voice-agent:1.0`).
- **في قاعدة البيانات:** الدوال والـ RLS المضافة متوافقة للخلف مع الحجوزات القديمة (`doctor_id IS NULL`) ولا تحذف أي أعمدة أو بيانات تاريخية.
