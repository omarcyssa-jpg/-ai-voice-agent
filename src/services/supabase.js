export const SUPABASE_URL =
  import.meta.env.VITE_SUPABASE_URL || 'https://bdbnenxbvbecotlocbmp.supabase.co';
export const SUPABASE_ANON_KEY =
  import.meta.env.VITE_SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImJkYm5lbnhidmJlY290bG9jYm1wIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTM3MDE0NTgsImV4cCI6MjEwOTI3NzQ1OH0.oaHJc0Q6qoXtnHhG4ajBztHLmowklTGDoErtPT-lsIQ';

const REST_URL = `${SUPABASE_URL}/rest/v1`;
const REQUEST_TIMEOUT_MS = 12000;
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

const DEFAULT_HEADERS = {
  apikey: SUPABASE_ANON_KEY,
  Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
  'Content-Type': 'application/json',
};

const responseCache = new Map();
const inFlightGets = new Map();

export function sanitizeText(value, maxLength = 300) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/[<>]/g, '')
    .trim()
    .slice(0, maxLength);
}

export function normalizeDigits(value) {
  if (!value) return '';
  const ar = '٠١٢٣٤٥٦٧٨٩';
  const fa = '۰۱۲۳۴۵۶۷۸۹';
  return String(value)
    .replace(/[٠-٩]/g, (d) => String(ar.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String(fa.indexOf(d)))
    .replace(/\D/g, '');
}

export function sanitizePhone(value) {
  const digits = normalizeDigits(value);
  if (/^009665\d{8}$/.test(digits)) return '0' + digits.slice(5);
  if (/^9665\d{8}$/.test(digits)) return '0' + digits.slice(3);
  if (/^5\d{8}$/.test(digits)) return '0' + digits;
  if (/^05\d{8}$/.test(digits)) return digits;
  const fallback = String(value || '').replace(/[^\d+\-\s()]/g, '').trim().slice(0, 25);
  return fallback;
}

export function sanitizeNationalId(value) {
  const digits = normalizeDigits(value);
  return digits ? digits.slice(0, 10) : '';
}

export function invalidateCache(prefix = '') {
  if (!prefix) {
    responseCache.clear();
    return;
  }
  for (const key of responseCache.keys()) {
    if (key.startsWith(prefix)) {
      responseCache.delete(key);
    }
  }
}

async function apiRequest(endpoint, options = {}) {
  const { timeoutMs = REQUEST_TIMEOUT_MS, cacheTtlMs = 0, cacheKey, ...fetchOptions } = options;
  const method = (fetchOptions.method || 'GET').toUpperCase();
  const effectiveCacheKey = cacheKey || endpoint;

  if (method === 'GET' && cacheTtlMs > 0) {
    const cached = responseCache.get(effectiveCacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.value;
    }
    if (inFlightGets.has(effectiveCacheKey)) {
      return inFlightGets.get(effectiveCacheKey);
    }
  }

  const executeFetch = async () => {
    const url = `${REST_URL}/${endpoint}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const config = {
      ...fetchOptions,
      signal: controller.signal,
      headers: {
        ...DEFAULT_HEADERS,
        ...(fetchOptions.headers || {}),
      },
    };

    try {
      const response = await fetch(url, config);
      if (!response.ok) {
        let errorText = '';
        let errorCode = '';
        try {
          const errJson = await response.json();
          errorText = errJson.message || errJson.error || errJson.hint || JSON.stringify(errJson);
          errorCode = errJson.code || '';
        } catch {
          errorText = `HTTP ${response.status} ${response.statusText}`;
        }
        return { success: false, status: response.status, code: errorCode, error: errorText };
      }

      if (response.status === 204) {
        return { success: true, status: 204, data: null };
      }

      const data = await response.json();
      const result = { success: true, status: response.status, data };

      if (method === 'GET' && cacheTtlMs > 0) {
        responseCache.set(effectiveCacheKey, {
          value: result,
          expiresAt: Date.now() + cacheTtlMs,
        });
      }

      return result;
    } catch (err) {
      const isTimeout = err.name === 'AbortError';
      return {
        success: false,
        status: isTimeout ? 408 : 0,
        error: isTimeout ? 'انتهت مهلة الاتصال بالخادم، يرجى المحاولة مجدداً' : err.message || 'Network connection failed',
      };
    } finally {
      clearTimeout(timer);
    }
  };

  if (method === 'GET' && cacheTtlMs > 0) {
    const promise = executeFetch().finally(() => inFlightGets.delete(effectiveCacheKey));
    inFlightGets.set(effectiveCacheKey, promise);
    return promise;
  }

  return executeFetch();
}

function mapBookingError(res) {
  const rawError = String(res?.error || '');
  const lower = rawError.toLowerCase();

  const knownPrefixes = [
    { key: 'MISSING_SLOT', status: 400, msg: 'لازم تحديد التاريخ والوقت قبل الحجز.' },
    { key: 'INVALID_PHONE', status: 400, msg: 'رقم الجوال غير صحيح، لازم يكون بصيغة 05xxxxxxxx.' },
    { key: 'INVALID_NATIONAL_ID', status: 400, msg: 'رقم الهوية لازم يكون 10 أرقام ويبدأ بـ 1 أو 2.' },
    { key: 'PHONE_ALREADY_USED', status: 409, msg: 'رقم الجوال هذا مسجل لمريض ثاني بهوية مختلفة.' },
    { key: 'NATIONAL_ID_ALREADY_USED', status: 409, msg: 'رقم الهوية هذا مسجل مسبقاً برقم جوال مختلف.' },
    { key: 'PATIENT_DOUBLE_BOOKING', status: 409, msg: 'المريض عنده موعد ثاني في نفس التاريخ والوقت.' },
    { key: 'DOCTOR_NOT_FOUND', status: 404, msg: 'الدكتور غير موجود أو غير نشط حالياً.' },
    { key: 'SLOT_TAKEN', status: 409, msg: 'هذا الوقت محجوز للدكتور، اختر وقتاً آخر.' },
    { key: 'NO_DOCTOR_AVAILABLE', status: 409, msg: 'لا يوجد دكتور متاح في هذا الوقت، يرجى اختيار وقت آخر.' },
  ];

  for (const item of knownPrefixes) {
    if (rawError.includes(item.key)) {
      const parts = rawError.split(`${item.key}:`);
      const extracted = parts[1] ? parts[1].trim() : item.msg;
      return {
        success: false,
        status: item.status,
        code: item.key,
        error: extracted || item.msg,
      };
    }
  }

  if (
    res?.code === '23505' ||
    lower.includes('23505') ||
    lower.includes('unique') ||
    lower.includes('conflict') ||
    lower.includes('already booked') ||
    lower.includes('no available doctor') ||
    res?.status === 409
  ) {
    return {
      success: false,
      status: 409,
      code: '23505',
      error: 'عذراً، هذا الموعد محجوز مسبقاً. يرجى اختيار موعد آخر.',
    };
  }

  return {
    success: false,
    status: res?.status || 400,
    code: res?.code || 'BOOKING_ERROR',
    error: rawError || 'تعذر إتمام الحجز، يرجى المحاولة مجدداً.',
  };
}

export const authService = {
  SESSION_KEY: 'afiya_admin_session',

  async login(email, password) {
    const cleanEmail = sanitizeText(email, 150).toLowerCase();
    const cleanPass = String(password || '').trim();

    if (!cleanEmail || !cleanPass) {
      return { success: false, error: 'يرجى إدخال البريد الإلكتروني وكلمة المرور' };
    }

    const rpcRes = await apiRequest('rpc/authenticate_admin', {
      method: 'POST',
      body: JSON.stringify({
        p_email: cleanEmail,
        p_password: cleanPass,
      }),
    });

    if (rpcRes.success && rpcRes.data) {
      if (!rpcRes.data.success) {
        return { success: false, error: rpcRes.data.error || 'بيانات تسجيل الدخول غير صحيحة' };
      }
      const user = rpcRes.data.user;
      const serverExpiry = rpcRes.data.expires_at ? new Date(rpcRes.data.expires_at).getTime() : 0;
      const sessionData = {
        id: user.id,
        email: user.email,
        full_name: user.full_name || 'مدير النظام',
        full_name_en: user.full_name_en || 'System Administrator',
        role: user.role || 'مسؤول النظام',
        role_en: user.role_en || 'System Admin',
        session_token: rpcRes.data.session_token || null,
        logged_at: new Date().toISOString(),
        expires_at: serverExpiry > Date.now() ? serverExpiry : Date.now() + SESSION_TTL_MS,
      };
      localStorage.setItem(this.SESSION_KEY, JSON.stringify(sessionData));
      return { success: true, user: sessionData };
    }

    if (rpcRes.status === 404 || (rpcRes.error || '').includes('authenticate_admin')) {
      const fallbackRes = await apiRequest(
        `admin_users?email=ilike.${encodeURIComponent(cleanEmail)}&select=id,email,password,full_name,full_name_en,role,role_en,is_active&limit=1`
      );
      if (!fallbackRes.success) {
        return { success: false, error: fallbackRes.error || 'تعذر الاتصال بقاعدة البيانات' };
      }
      const users = fallbackRes.data;
      if (!Array.isArray(users) || users.length === 0) {
        return { success: false, error: 'البريد الإلكتروني غير مسجل في النظام' };
      }
      const user = users[0];
      if (user.is_active === false) {
        return { success: false, error: 'هذا الحساب معطل مؤقتاً، يرجى مراجعة إدارة العيادة' };
      }
      if (user.password !== cleanPass) {
        return { success: false, error: 'كلمة المرور غير صحيحة، يرجى المحاولة مجدداً' };
      }

      try {
        await apiRequest(`admin_users?id=eq.${encodeURIComponent(user.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ last_login: new Date().toISOString() }),
        });
      } catch {}

      const sessionData = {
        id: user.id,
        email: user.email,
        full_name: user.full_name || 'مدير النظام',
        full_name_en: user.full_name_en || 'System Administrator',
        role: user.role || 'مسؤول النظام',
        role_en: user.role_en || 'System Admin',
        logged_at: new Date().toISOString(),
        expires_at: Date.now() + SESSION_TTL_MS,
      };
      localStorage.setItem(this.SESSION_KEY, JSON.stringify(sessionData));
      return { success: true, user: sessionData };
    }

    return { success: false, error: rpcRes.error || 'تعذر التحقق من بيانات الدخول' };
  },

  getCurrentUser() {
    try {
      const saved = localStorage.getItem(this.SESSION_KEY);
      if (!saved) return null;
      const parsed = JSON.parse(saved);
      if (parsed.expires_at && Date.now() > parsed.expires_at) {
        localStorage.removeItem(this.SESSION_KEY);
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  },

  isAuthenticated() {
    return !!this.getCurrentUser();
  },

  logout() {
    const current = this.getCurrentUser();
    if (current?.session_token) {
      apiRequest('rpc/logout_admin', {
        method: 'POST',
        body: JSON.stringify({ p_session_token: current.session_token }),
      }).catch(() => {});
    }
    localStorage.removeItem(this.SESSION_KEY);
    invalidateCache();
  },
};

export const taskService = {
  async getTasks() {
    const joined = await apiRequest(
      'tasks?select=*,doctors(id,name,name_en,title)&order=created_at.desc'
    );
    if (joined.success) return joined;
    return await apiRequest('tasks?select=*&order=created_at.desc');
  },

  async updateStatus(id, newStatus) {
    const allowed = ['New', 'In progress', 'Completed', 'Cancelled'];
    if (!allowed.includes(newStatus)) {
      return { success: false, error: 'Invalid status value' };
    }
    return await apiRequest(`tasks?id=eq.${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({ status: newStatus }),
    });
  },
};

export const knowledgeService = {
  async getFaqs() {
    const res = await apiRequest('knowledge_base?select=*&order=id.asc', {
      cacheTtlMs: 30000,
      cacheKey: 'knowledge_base_all',
    });
    if (res.success && Array.isArray(res.data)) {
      const seen = new Map();
      for (const row of res.data) {
        const key = (row.question_ar || '').trim();
        if (!key || !seen.has(key)) {
          seen.set(key || String(row.id), row);
        }
      }
      return { ...res, data: Array.from(seen.values()) };
    }
    return res;
  },

  async createFaq(faq) {
    const payload = {
      question_ar: sanitizeText(faq.questionAr, 500),
      answer_ar: sanitizeText(faq.answerAr, 2000),
      question_en: sanitizeText(faq.questionEn || faq.questionAr, 500),
      answer_en: sanitizeText(faq.answerEn || faq.answerAr, 2000),
      category: sanitizeText(faq.category || 'مواعيد العمل', 100),
      category_en: sanitizeText(faq.categoryEn || 'Operations', 100),
      enabled: faq.enabled !== undefined ? !!faq.enabled : true,
    };

    const res = await apiRequest('knowledge_base', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(payload),
    });
    if (res.success) invalidateCache('knowledge_base');
    return res;
  },

  async updateFaq(id, faq) {
    const payload = {};
    if (faq.questionAr !== undefined) payload.question_ar = sanitizeText(faq.questionAr, 500);
    if (faq.answerAr !== undefined) payload.answer_ar = sanitizeText(faq.answerAr, 2000);
    if (faq.questionEn !== undefined) payload.question_en = sanitizeText(faq.questionEn, 500);
    if (faq.answerEn !== undefined) payload.answer_en = sanitizeText(faq.answerEn, 2000);
    if (faq.category !== undefined) payload.category = sanitizeText(faq.category, 100);
    if (faq.categoryEn !== undefined) payload.category_en = sanitizeText(faq.categoryEn, 100);
    if (faq.enabled !== undefined) payload.enabled = !!faq.enabled;

    const res = await apiRequest(`knowledge_base?id=eq.${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(payload),
    });
    if (res.success) invalidateCache('knowledge_base');
    return res;
  },

  async toggleEnabled(id, currentEnabled) {
    return this.updateFaq(id, { enabled: !currentEnabled });
  },

  async deleteFaq(id) {
    const res = await apiRequest(`knowledge_base?id=eq.${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (res.success) invalidateCache('knowledge_base');
    return res;
  },
};

export const voiceSettingsService = {
  SETTINGS_ID: 'current_settings',

  async getSettings() {
    const res = await apiRequest(`voice_settings?id=eq.${this.SETTINGS_ID}&select=*&limit=1`, {
      cacheTtlMs: 30000,
      cacheKey: 'voice_settings_current',
    });
    if (res.success && Array.isArray(res.data) && res.data.length > 0) {
      const row = res.data[0];
      return {
        success: true,
        data: {
          voiceId: row.voice_id || 'sarah',
          dialectId: row.dialect_id || 'najdi',
          speed: row.speed || '1.0',
          pitch: row.pitch || 'normal',
          strictness: row.strictness || 'strict',
          englishFallback: row.english_fallback !== undefined ? row.english_fallback : true,
          bargeIn: row.barge_in !== undefined ? row.barge_in : true,
          customPrompt: row.custom_prompt || '',
          updatedAt: row.updated_at,
        },
      };
    }
    return res;
  },

  async saveSettings(settings) {
    const payload = {
      id: this.SETTINGS_ID,
      voice_id: sanitizeText(settings.voiceId, 50),
      dialect_id: sanitizeText(settings.dialectId, 50),
      speed: sanitizeText(settings.speed, 20),
      pitch: sanitizeText(settings.pitch, 20),
      strictness: sanitizeText(settings.strictness, 50),
      english_fallback: !!settings.englishFallback,
      barge_in: !!settings.bargeIn,
      custom_prompt: sanitizeText(settings.customPrompt || '', 2000),
      updated_at: new Date().toISOString(),
    };

    const res = await apiRequest('voice_settings', {
      method: 'POST',
      headers: {
        Prefer: 'resolution=merge-duplicates,return=representation',
      },
      body: JSON.stringify(payload),
    });
    if (res.success) invalidateCache('voice_settings');
    return res;
  },
};

export const scheduleService = {
  async getSchedule() {
    const res = await apiRequest('clinic_schedule?select=*&order=display_order.asc', {
      cacheTtlMs: 30000,
      cacheKey: 'clinic_schedule_all',
    });
    if (res.success && Array.isArray(res.data) && res.data.length > 0) {
      return {
        success: true,
        data: res.data.map((row) => ({
          id: row.id,
          dayAr: row.day_ar,
          dayEn: row.day_en,
          open: row.open_time,
          close: row.close_time,
          isOpen: row.is_open,
          displayOrder: row.display_order,
        })),
      };
    }
    const fallback = await clinicSettingsService.getSettings();
    return {
      success: fallback.success,
      data: fallback.data?.schedule || [],
    };
  },

  async saveSchedule(scheduleList, clinicInfo = {}) {
    if (!Array.isArray(scheduleList)) return { success: false, error: 'Invalid schedule array' };

    const payload = scheduleList.map((item, idx) => ({
      id: sanitizeText(item.id, 10),
      day_ar: sanitizeText(item.dayAr, 50),
      day_en: sanitizeText(item.dayEn, 50),
      open_time: sanitizeText(item.open, 20),
      close_time: sanitizeText(item.close, 20),
      is_open: !!item.isOpen,
      display_order: item.displayOrder !== undefined ? item.displayOrder : idx + 1,
      updated_at: new Date().toISOString(),
    }));

    const res = await apiRequest('clinic_schedule', {
      method: 'POST',
      headers: {
        Prefer: 'resolution=merge-duplicates,return=representation',
      },
      body: JSON.stringify(payload),
    });

    try {
      await apiRequest(`clinic_settings?id=eq.${clinicSettingsService.CLINIC_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({
          schedule: scheduleList,
          updated_at: new Date().toISOString(),
        }),
      });
    } catch {}

    try {
      const summaryAr = scheduleList
        .map((d) => (!d.isOpen ? `${d.dayAr}: مغلق` : `${d.dayAr}: من ${d.open} حتى ${d.close}`))
        .join('، ');
      const clinicName = sanitizeText(clinicInfo.clinicNameAr || 'عيادات عافية فرع الرياض', 200);
      const address = sanitizeText(clinicInfo.addressAr || 'طريق الملك فهد - حي العليا، الرياض', 300);
      const answerAr = `تستقبلكم ${clinicName} وفق أوقات العمل التالية: ${summaryAr}. موقعنا: ${address}.`;

      await apiRequest('knowledge_base?category=eq.%D9%85%D9%88%D8%A7%D8%B9%D9%8A%D8%AF%20%D8%A7%D9%84%D8%B9%D9%85%D9%84', {
        method: 'PATCH',
        body: JSON.stringify({ answer_ar: answerAr }),
      });
    } catch {}

    invalidateCache('clinic_schedule');
    invalidateCache('clinic_settings');
    invalidateCache('knowledge_base');
    return res.success ? res : { success: true };
  },
};

export const clinicSettingsService = {
  CLINIC_ID: 'riyadh_branch',

  async getSettings() {
    const res = await apiRequest(`clinic_settings?id=eq.${this.CLINIC_ID}&select=*&limit=1`, {
      cacheTtlMs: 30000,
      cacheKey: 'clinic_settings_current',
    });
    if (res.success && Array.isArray(res.data) && res.data.length > 0) {
      const row = res.data[0];
      return {
        success: true,
        data: {
          clinicNameAr: row.clinic_name_ar || 'عيادات عافية - فرع الرياض',
          clinicNameEn: row.clinic_name_en || 'Afiya Clinics - Riyadh Branch',
          primaryPhone: row.primary_phone || '011 234 5678',
          backupPhone: row.backup_phone || '',
          addressAr: row.address_ar || 'طريق الملك فهد - حي العليا، الرياض',
          addressEn: row.address_en || 'King Fahd Rd, Al-Olayya, Riyadh',
          welcomeAr: row.welcome_ar || 'أهلاً بك في عيادات عافية، معك المساعد الصوتي. كيف أقدر أساعدك اليوم؟',
          welcomeEn: row.welcome_en || "Hello, I'm Afiya's assistant. How can I help you today?",
          emergencyAr:
            row.emergency_ar ||
            'في الحالات الطارئة، يرجى الاتصال بالإسعاف فوراً (997) أو التوجه لأقرب طوارئ. المساعد الصوتي مخصص للخدمات الإدارية وحجز المواعيد فقط ولا يقدم تشخيصاً طبياً.',
          emergencyEn:
            row.emergency_en ||
            'For a medical emergency, contact local emergency services immediately (997). This assistant is for administrative services only.',
          schedule: row.schedule || [],
          updatedAt: row.updated_at,
        },
      };
    }
    return res;
  },

  async saveSettings(settings) {
    const payload = {
      id: this.CLINIC_ID,
      clinic_name_ar: sanitizeText(settings.clinicNameAr || 'عيادات عافية - فرع الرياض', 200),
      clinic_name_en: sanitizeText(settings.clinicNameEn || 'Afiya Clinics - Riyadh Branch', 200),
      primary_phone: sanitizeText(settings.primaryPhone, 50),
      backup_phone: settings.backupPhone ? sanitizeText(settings.backupPhone, 50) : '',
      address_ar: sanitizeText(settings.addressAr || 'طريق الملك فهد - حي العليا، الرياض', 500),
      address_en: sanitizeText(settings.addressEn || 'King Fahd Rd, Al-Olayya, Riyadh', 500),
      welcome_ar: sanitizeText(settings.welcomeAr, 1000),
      welcome_en: sanitizeText(settings.welcomeEn, 1000),
      emergency_ar: sanitizeText(settings.emergencyAr, 1000),
      emergency_en: sanitizeText(settings.emergencyEn, 1000),
      schedule: settings.schedule,
      updated_at: new Date().toISOString(),
    };

    const res = await apiRequest('clinic_settings', {
      method: 'POST',
      headers: {
        Prefer: 'resolution=merge-duplicates,return=representation',
      },
      body: JSON.stringify(payload),
    });

    if (res.success) invalidateCache('clinic_settings');

    if (Array.isArray(settings.schedule) && settings.schedule.length > 0) {
      try {
        await scheduleService.saveSchedule(settings.schedule, {
          clinicNameAr: settings.clinicNameAr,
          addressAr: settings.addressAr,
        });
      } catch {}
    }

    return res;
  },
};

export const clinicService = {
  async getClinics() {
    return await apiRequest('clinics?is_active=eq.true&order=name.asc', {
      cacheTtlMs: 60000,
      cacheKey: 'clinics_active',
    });
  },
  async getAllClinics() {
    return await apiRequest('clinics?order=name.asc');
  },
};

export const doctorService = {
  async getActiveDoctors(specialty = null) {
    let endpoint = 'doctors?is_active=eq.true&order=name.asc';
    if (specialty) {
      endpoint += `&specialty_code=ilike.${encodeURIComponent(specialty)}`;
    }
    return await apiRequest(endpoint, {
      cacheTtlMs: 30000,
      cacheKey: `doctors_active_${specialty || 'all'}`,
    });
  },

  async getAllDoctors() {
    const currentUser = authService.getCurrentUser();
    if (currentUser?.session_token) {
      const rpcRes = await apiRequest('rpc/admin_list_doctors', {
        method: 'POST',
        body: JSON.stringify({ p_session_token: currentUser.session_token }),
      });
      if (rpcRes.success) return rpcRes;
      if (rpcRes.code === '42501') {
        authService.logout();
        return { success: false, status: 401, error: 'انتهت صلاحية الجلسة، يرجى إعادة تسجيل الدخول' };
      }
      if (rpcRes.status !== 404) return rpcRes;
    }
    return await apiRequest('doctors?select=*,clinics(name,name_en)&order=name.asc');
  },

  async toggleDoctorStatus(id, currentActive) {
    const currentUser = authService.getCurrentUser();
    if (currentUser?.session_token) {
      const rpcRes = await apiRequest('rpc/admin_toggle_doctor', {
        method: 'POST',
        body: JSON.stringify({
          p_session_token: currentUser.session_token,
          p_doctor_id: id,
          p_is_active: !currentActive,
        }),
      });
      if (rpcRes.success) {
        invalidateCache('doctors_active');
        return rpcRes;
      }
      if (rpcRes.code === '42501') {
        authService.logout();
        return { success: false, status: 401, error: 'انتهت صلاحية الجلسة، يرجى إعادة تسجيل الدخول' };
      }
      if (rpcRes.status !== 404) return rpcRes;
    }

    const res = await apiRequest(`doctors?id=eq.${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({ is_active: !currentActive }),
    });
    if (res.success) invalidateCache('doctors_active');
    return res;
  },

  async addDoctor(doctorData) {
    const currentUser = authService.getCurrentUser();
    const cleanName = sanitizeText(doctorData.name, 150);
    const cleanNameEn = sanitizeText(doctorData.nameEn || doctorData.name, 150);
    const cleanTitle = sanitizeText(doctorData.title || 'طبيب أخصائي', 100);
    const cleanTitleEn = sanitizeText(doctorData.titleEn || 'Specialist', 100);
    const cleanSpec = sanitizeText(doctorData.specialtyCode || 'General', 100);
    const cleanSpecAr = sanitizeText(doctorData.specialtyAr || 'الطب العام', 100);

    if (currentUser?.session_token) {
      const rpcRes = await apiRequest('rpc/admin_add_doctor', {
        method: 'POST',
        body: JSON.stringify({
          p_session_token: currentUser.session_token,
          p_clinic_id: doctorData.clinicId || null,
          p_name: cleanName,
          p_name_en: cleanNameEn,
          p_title: cleanTitle,
          p_title_en: cleanTitleEn,
          p_specialty_code: cleanSpec,
          p_specialty_ar: cleanSpecAr,
          p_is_active: doctorData.isActive !== undefined ? !!doctorData.isActive : true,
        }),
      });
      if (rpcRes.success) {
        invalidateCache('doctors_active');
        return rpcRes;
      }
      if (rpcRes.code === '42501') {
        authService.logout();
        return { success: false, status: 401, error: 'انتهت صلاحية الجلسة، يرجى إعادة تسجيل الدخول' };
      }
      if (rpcRes.status !== 404) return rpcRes;
    }

    const payload = {
      clinic_id: doctorData.clinicId || null,
      name: cleanName,
      name_en: cleanNameEn,
      title: cleanTitle,
      title_en: cleanTitleEn,
      specialty_code: cleanSpec,
      specialty_ar: cleanSpecAr,
      is_active: doctorData.isActive !== undefined ? !!doctorData.isActive : true,
    };
    const res = await apiRequest('doctors', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(payload),
    });
    if (res.success) invalidateCache('doctors_active');
    return res;
  },
};

const activeBookings = new Set();

export const appointmentService = {
  async checkAvailability(specialty, preferredDate, preferredTime) {
    const rpcRes = await apiRequest('rpc/check_slot_availability', {
      method: 'POST',
      body: JSON.stringify({
        p_specialty: sanitizeText(specialty, 100),
        p_preferred_date: sanitizeText(preferredDate, 100),
        p_preferred_time: sanitizeText(preferredTime, 100),
      }),
    });
    if (rpcRes.success) return rpcRes;

    const docsRes = await doctorService.getActiveDoctors(specialty);
    if (!docsRes.success || !Array.isArray(docsRes.data)) return docsRes;

    const tasksRes = await apiRequest(
      `tasks?specialty=ilike.${encodeURIComponent(specialty)}&preferred_date=eq.${encodeURIComponent(
        preferredDate
      )}&preferred_time=eq.${encodeURIComponent(preferredTime)}&status=neq.Cancelled&select=doctor_id`
    );
    const bookedIds = new Set(
      Array.isArray(tasksRes.data) ? tasksRes.data.map((r) => r.doctor_id).filter(Boolean) : []
    );
    const availableCount = docsRes.data.filter((d) => !bookedIds.has(d.id)).length;
    return {
      success: true,
      data: {
        specialty,
        preferred_date: preferredDate,
        preferred_time: preferredTime,
        total_doctors: docsRes.data.length,
        available_doctors: availableCount,
        is_available: availableCount > 0,
      },
    };
  },

  async bookAppointment(appointmentData) {
    const cleanPhone = sanitizePhone(appointmentData.phone);
    const cleanNationalId = sanitizeNationalId(appointmentData.national_id);
    const slotFingerprint = `${cleanPhone}-${appointmentData.specialty}-${appointmentData.preferred_date}-${appointmentData.preferred_time}`;

    if (activeBookings.has(slotFingerprint)) {
      return {
        success: false,
        status: 429,
        code: 'DUPLICATE_IN_FLIGHT',
        error: 'جاري تسجيل هذا الموعد حالياً، يرجى الانتظار لحظة.',
      };
    }

    activeBookings.add(slotFingerprint);
    try {
      let res;
      if (cleanNationalId) {
        const directPayload = {
          customer: sanitizeText(appointmentData.customer || 'مراجع عيادات عافية', 150),
          customer_en: sanitizeText(appointmentData.customerEn || appointmentData.customer || 'Patient', 150),
          phone: cleanPhone,
          national_id: cleanNationalId,
          specialty: sanitizeText(appointmentData.specialty || 'Dental', 100),
          specialty_ar: sanitizeText(appointmentData.specialtyAr || 'طب الأسنان', 100),
          preferred_date: sanitizeText(appointmentData.preferred_date || 'اليوم', 100),
          preferred_time: sanitizeText(appointmentData.preferred_time || '10:00 AM', 100),
          status: 'New',
          priority: sanitizeText(appointmentData.priority || 'urgent', 50),
          type: 'Appointment',
          channel: sanitizeText(appointmentData.channel || 'voice', 50),
          request: sanitizeText(appointmentData.request || 'طلب حجز موعد عبر المساعد الصوتي', 1500),
          request_en: sanitizeText(appointmentData.requestEn || 'Voice appointment booking', 1500),
          transcript: Array.isArray(appointmentData.transcript) ? appointmentData.transcript : [],
          doctor_id: appointmentData.doctor_id || null,
        };
        res = await apiRequest('tasks', {
          method: 'POST',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify(directPayload),
        });
        if (res.success && Array.isArray(res.data) && res.data[0]) {
          return {
            success: true,
            task: res.data[0],
            doctorId: res.data[0].doctor_id,
            doctorName: null,
          };
        }
      } else {
        const payload = {
          p_customer: sanitizeText(appointmentData.customer || 'مراجع عيادات عافية', 150),
          p_customer_en: sanitizeText(appointmentData.customerEn || appointmentData.customer || 'Patient', 150),
          p_phone: cleanPhone,
          p_specialty: sanitizeText(appointmentData.specialty || 'Dental', 100),
          p_specialty_ar: sanitizeText(appointmentData.specialtyAr || 'طب الأسنان', 100),
          p_preferred_date: sanitizeText(appointmentData.preferred_date || 'اليوم', 100),
          p_preferred_time: sanitizeText(appointmentData.preferred_time || '10:00 AM', 100),
          p_request: sanitizeText(appointmentData.request || '', 1500),
          p_request_en: sanitizeText(appointmentData.requestEn || '', 1500),
          p_priority: sanitizeText(appointmentData.priority || 'urgent', 50),
          p_channel: sanitizeText(appointmentData.channel || 'voice', 50),
          p_transcript: Array.isArray(appointmentData.transcript) ? appointmentData.transcript : [],
          p_doctor_id: appointmentData.doctor_id || null,
        };

        res = await apiRequest('rpc/book_appointment', {
          method: 'POST',
          body: JSON.stringify(payload),
        });

        if (res.success && res.data) {
          return {
            success: true,
            task: res.data.task || res.data,
            doctorId: res.data.doctor_id,
            doctorName: res.data.doctor_name,
          };
        }
      }

      return mapBookingError(res);
    } finally {
      activeBookings.delete(slotFingerprint);
    }
  },
};

export const privacyService = {
  async purgePatientRecords(identifier) {
    const cleanRaw = sanitizeText(identifier, 100);
    if (!cleanRaw) {
      return { success: false, error: 'يرجى إدخال رقم الجوال أو رقم الهوية أو رقم التذكرة' };
    }

    const currentUser = authService.getCurrentUser();
    if (currentUser?.session_token) {
      const rpcRes = await apiRequest('rpc/purge_patient_records', {
        method: 'POST',
        body: JSON.stringify({
          p_session_token: currentUser.session_token,
          p_identifier: cleanRaw,
        }),
      });
      if (rpcRes.success && rpcRes.data) {
        return rpcRes.data;
      }
      if (rpcRes.code === '42501') {
        authService.logout();
        return { success: false, status: 401, error: 'انتهت صلاحية الجلسة، يرجى إعادة تسجيل الدخول' };
      }
      if (rpcRes.status !== 404) return rpcRes;
    }

    const normPhoneVal = sanitizePhone(cleanRaw);
    const normNidVal = sanitizeNationalId(cleanRaw);
    const orFilters = [`id.eq.${encodeURIComponent(cleanRaw)}`];
    if (normPhoneVal) orFilters.push(`phone.eq.${encodeURIComponent(normPhoneVal)}`);
    if (normNidVal) orFilters.push(`national_id.eq.${encodeURIComponent(normNidVal)}`);

    const filterQuery = `or=(${orFilters.join(',')})`;

    const delRes = await apiRequest(`tasks?${filterQuery}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=representation' },
    });
    if (delRes.success && Array.isArray(delRes.data) && delRes.data.length > 0) {
      return { success: true, mode: 'deleted', deleted_count: delRes.data.length };
    }

    const redactRes = await apiRequest(`tasks?${filterQuery}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        customer: 'سجل محذوف (PDPL)',
        customer_en: 'Purged Record (PDPL)',
        phone: '0500000000',
        national_id: null,
        request: '[تم حجب البيانات بناءً على طلب المراجع]',
        request_en: '[Redacted per patient PDPL erasure request]',
        transcript: [],
        status: 'Cancelled',
      }),
    });
    if (redactRes.success) {
      return {
        success: true,
        mode: 'anonymized',
        deleted_count: Array.isArray(redactRes.data) ? redactRes.data.length : 0,
      };
    }

    return redactRes;
  },
};
