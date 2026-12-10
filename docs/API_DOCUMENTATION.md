# توثيق واجهات برمجة التطبيقات والأمان — API Security & Documentation

**المشروع:** نظام عيادات عافية للمساعد الصوتي الذكي (Afiya Clinics AI Voice Agent)  
**الإصدار:** 2.0  

---

## 1. معمارية الأمان وحوكمة الوصول (API Security Architecture)

تم تصميم طبقة الحماية عبر **4 مستويات متكاملة**:

### أ) تشفير كلمات المرور، قفل المحاولات، وتوكنات الجلسة الخادمية (`admin_users` و `admin_sessions`)
- **المشكلة السابقة:** كان جدول `admin_users` مفتوحاً للقراءة المباشرة عبر REST ومزوداً بكلمة مرور نصية.
- **الحل المنفذ:**
  - استخدام خوارزمية **bcrypt** عبر امتداد PostgreSQL `pgcrypto` (`crypt(..., gen_salt('bf'))`).
  - تطبيق سياسة RLS صارمة على `admin_users` و `admin_sessions` تمنع أي قراءة أو تعديل عبر مفتاح `anon` (`auth.role() = 'service_role'` فقط).
  - تمرير المصادقة عبر دالة `authenticate_admin(p_email, p_password)` مع **قفل تلقائي للحساب لمدة 15 دقيقة بعد 5 محاولات خاطئة** لمنع هجمات التخمين (Brute-Force).
  - إصدار رمز جلسة عشوائي (`session_token` بطول 256-bit) يُخزَّن تجزئته (`SHA-256`) في `admin_sessions` لمدة 8 ساعات، ولا تقبل دوال الإدارة والحذف (`admin_*` و `purge_patient_records`) إلا التحقق من هذا الرمز المشفر عبر `verify_admin_session(p_session_token)` وليس مجرد البريد الإلكتروني.
  - إبطال رمز الجلسة فورياً على الخادم عبر `logout_admin(p_session_token)` عند تسجيل الخروج.

### ب) سياسات أمان الصفوف للعيادات والأطباء (RLS Policies)
| الجدول | صلاحية الزائر العام (`anon`) | صلاحية الإدارة / الخادم (`authenticated` / `service_role` / Admin RPC) |
| :--- | :--- | :--- |
| `clinics` | قراءة العيادات النشطة فقط (`is_active = true`) | قراءة وإدارة كاملة |
| `doctors` | قراءة الأطباء النشطين فقط (`is_active = true`) | عرض الكل (شاملاً المتوقفين) + الإضافة والتفعيل/الإيقاف عبر RPCs محمية |
| `admin_users` | **ممنوع تماماً** (قراءة وكتابة مرفوضة) | إدارة عبر `service_role` والتحقق عبر `authenticate_admin` |
| `tasks` | قراءة وإدخال مع منع الحجز المزدوج بالفهارس الفريدة | متابعة الحالات + الحذف النهائي وفق نظام PDPL |

### ج) حماية النقل والمدخلات (Transport & Input Hardening)
1. **تعقيم المدخلات (`sanitizeText`, `sanitizePhone`):** تنقية كافة الحقول النصية من أحرف التحكم والوسوم `< >` وتقييد الأطوال قبل إرسالها لـ Supabase.
2. **الحماية من التكرار المتزامن (In-flight Deduplication):** منع إرسال نفس طلب الحجز مرتين خلال أجزاء من الثانية عبر `activeBookings` في الواجهة و `FOR UPDATE SKIP LOCKED` في قاعدة البيانات.
3. **إعدادات البيئة (`.env`):** فصل روابط ومفاتيح `SUPABASE` و `n8n` عبر متغيرات البيئة `VITE_*` وتجاهل ملفات `.env` في Git.
4. **ترويسات الأمان HTTP (في `vercel.json` و `nginx.conf`):**
   - `X-Frame-Options: DENY` (منع Clickjacking)
   - `X-Content-Type-Options: nosniff`
   - `Referrer-Policy: strict-origin-when-cross-origin`
   - `Permissions-Policy: microphone=(self), camera=(), geolocation=()` (قصر الميكروفون على النطاق الرسمي فقط)
   - `Strict-Transport-Security` (فرض HTTPS)

---

## 2. مرجع نقاط الاتصال الرئيسية (API Endpoints Reference)

> المواصفة القياسية الكاملة متوفرة في ملف [`docs/openapi.yaml`](./openapi.yaml).

### 1) حجز موعد ذري ومنع التضارب (`POST /rest/v1/rpc/book_appointment` أو `POST /rest/v1/tasks`)
تتكامل الواجهة مع قواعد التحقق الفعلية داخل قاعدة البيانات الحية:
- التوحيد التلقائي للتاريخ والوقت عبر `fmt_visit_date` و `fmt_visit_time` و `trg_tasks_standardize_slot`.
- التحقق الصارم عبر Trigger `tasks_validate_booking`:
  - `INVALID_PHONE`: التحقق من الجوال السعودي (`05xxxxxxxx`) عبر `norm_phone`.
  - `INVALID_NATIONAL_ID` و `PHONE_ALREADY_USED` و `NATIONAL_ID_ALREADY_USED`: التحقق من الهوية الوطنية (`1xxxxxxxxx` / `2xxxxxxxxx`) وعدم تضاربها مع جوال آخر عبر `norm_digits`.
  - `PATIENT_DOUBLE_BOOKING`: منع المريض من حجز موعدين متزامنين.
  - `SLOT_TAKEN` و `NO_DOCTOR_AVAILABLE` و `23505`: منع الحجز المزدوج للطبيب باستخدام `pg_advisory_xact_lock` والفهارس الفريدة `idx_tasks_doctor_slot` و `idx_tasks_legacy_slot`.

```bash
curl -X POST "https://YOUR_PROJECT.supabase.co/rest/v1/rpc/book_appointment" \
  -H "apikey: YOUR_SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer YOUR_SUPABASE_ANON_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "p_customer": "سعد القحطاني",
    "p_phone": "0551234567",
    "p_specialty": "Dental",
    "p_specialty_ar": "طب الأسنان",
    "p_preferred_date": "2026-12-05",
    "p_preferred_time": "10:00 AM",
    "p_channel": "voice"
  }'
```

### 2) فحص توفر الخانة الزمنية (`POST /rest/v1/rpc/check_slot_availability`)
تُرجع عدد الأطباء النشطين الكلي وعدد الأطباء المتاحين في نفس التاريخ والوقت قبل تنفيذ الحجز.

### 3) مصادقة المشرف الآمنة (`POST /rest/v1/rpc/authenticate_admin`)
تتحقق من البريد وكلمة المرور المشفرة بـ `bcrypt` وتحدّث `last_login`.

### 4) دوال إدارة الأطباء المحمية
- `POST /rest/v1/rpc/admin_list_doctors` — جلب جميع الأطباء (النشطين والمتوقفين).
- `POST /rest/v1/rpc/admin_toggle_doctor` — تفعيل أو إيقاف طبيب (`is_active`) مع حفظ سجل مواعيده.
- `POST /rest/v1/rpc/admin_add_doctor` — إضافة طبيب جديد وربطه بعيادته.

### 5) الامتثال وحق الحذف PDPL (`POST /rest/v1/rpc/purge_patient_records`)
حذف جميع سجلات المراجع المرتبطة برقم الجوال أو رقم التذكرة نهائياً من قاعدة البيانات وإرجاع عدد السجلات المحذوفة (`deleted_count`).

### 6) بوابة المساعد الصوتي n8n (`POST /webhook/voice-agent`)
- **نوع الطلب:** `multipart/form-data`
- **الحقول المرسلة:** `data` (ملف الصوت WebM)، `file`، `lang` (`ar` أو `en`).
- **المهلة الزمنية (Timeout):** 25 ثانية.
- **هيكل الاستجابة المتوقع:**
```json
{
  "replyText": "تم تأكيد موعدك في عيادة الأسنان.",
  "audio": "data:audio/mp3;base64,...",
  "task": {
    "task_code": "TSK-261205-1024",
    "saved_in_db": true,
    "customer_name": "سعد القحطاني",
    "phone": "0551234567",
    "specialty": "Dental",
    "preferred_date": "2026-12-05",
    "preferred_time": "10:00 AM"
  }
}
```
> **تنبيه مهم لمنع التكرار مع n8n:** إذا قام سير العمل في n8n بحفظ الموعد في Supabase مباشرةً قبل إرسال الرد للواجهة، يجب تمرير `"saved_in_db": true` داخل `task` لكي تقوم الواجهة بالمزامنة فوراً دون إعادة إدراج الموعد مرة ثانية.
