import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { appointmentService, taskService } from '../services/supabase';

const TaskContext = createContext();

const AUTO_SYNC_INTERVAL_MS = 45000;

function formatTimeAgo(isoString) {
  if (!isoString) return 'منذ قليل';
  try {
    const diffMs = Date.now() - new Date(isoString).getTime();
    const diffMins = Math.floor(diffMs / 60000);
    if (diffMins < 1) return 'الآن';
    if (diffMins < 60) return `منذ ${diffMins} دقيقة`;
    const h = Math.floor(diffMins / 60);
    if (h < 24) return `منذ ${h} ساعة`;
    return `منذ ${Math.floor(h / 24)} يوم`;
  } catch {
    return 'منذ قليل';
  }
}

function formatTimeAgoEn(isoString) {
  if (!isoString) return 'Just now';
  try {
    const diffMs = Date.now() - new Date(isoString).getTime();
    const diffMins = Math.floor(diffMs / 60000);
    if (diffMins < 1) return 'Just now';
    if (diffMins < 60) return `${diffMins}m ago`;
    const h = Math.floor(diffMins / 60);
    if (h < 24) return `${h}h ago`;
    return `${Math.floor(h / 24)}d ago`;
  } catch {
    return 'Just now';
  }
}

function safeParseTranscript(data) {
  if (!data) return [];
  if (Array.isArray(data)) return data;
  if (typeof data === 'string') {
    const trimmed = data.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [{ role: 'user', text: trimmed, time: '—' }];
    }
  }
  return [];
}

const SPECIALTY_MAP = {
  Dental: 'طب الأسنان',
  General: 'الطب العام',
  Cardiology: 'عيادة القلب',
  Dermatology: 'الجلدية والليزر',
  Pharmacy: 'الصيدلية',
  Cosmetic: 'عيادة التجميل',
};

function mapRow(row, overrideDoctorName = null) {
  const transcript = safeParseTranscript(row.transcript);
  const specEn = row.specialty || 'General';
  const specAr = row.specialty_ar || SPECIALTY_MAP[specEn] || specEn;
  const docObj = row.doctors && typeof row.doctors === 'object' ? row.doctors : null;

  const finalTranscript =
    transcript.length > 0
      ? transcript
      : row.request
      ? [
          { role: 'assistant', text: 'أهلاً بك في عيادات عافية، معك سارة المساعد الصوتي. كيف أقدر أساعدك اليوم؟', time: '—' },
          { role: 'customer', text: row.request, time: '—' },
          { role: 'assistant', text: 'تم تسجيل طلبك بنجاح. سيتواصل معك فريق الاستقبال قريباً.', time: '—' },
        ]
      : [];

  return {
    id: row.id,
    customer: row.customer || 'مراجع عيادات عافية',
    customerEn: row.customer_en || row.customer || 'Patient',
    phone: row.phone || '—',
    national_id: row.national_id || null,
    specialty: specEn,
    specialtyAr: specAr,
    preferred_date: row.preferred_date || 'اليوم',
    preferred_time: row.preferred_time || '',
    status: row.status || 'New',
    priority: row.priority || 'normal',
    type: row.type || 'Appointment',
    channel: row.channel || 'web',
    request: row.request || 'طلب مسجل عبر المساعد الصوتي',
    requestEn: row.request_en || row.request || 'Voice request',
    transcript: finalTranscript,
    hasRawTranscript: transcript.length > 0,
    audioUrl: row.audio_url || row.recording_url || row.call_audio || row.audio || null,
    sessionId: row.session_id || null,
    doctor_id: row.doctor_id || docObj?.id || null,
    doctorName: overrideDoctorName || docObj?.name || row.doctor_name || null,
    doctorNameEn: docObj?.name_en || overrideDoctorName || row.doctor_name || null,
    time: formatTimeAgo(row.created_at),
    timeEn: formatTimeAgoEn(row.created_at),
    created_at: row.created_at,
  };
}

export function TaskProvider({ children }) {
  const [tasks, setTasks] = useState(() => {
    try {
      const saved = localStorage.getItem('afiya_tasks_v2');
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });

  const [isSyncing, setIsSyncing] = useState(false);
  const [lastSyncTime, setLastSyncTime] = useState(null);
  const isFetchingRef = useRef(false);

  const fetchTasksFromSupabase = useCallback(async () => {
    if (isFetchingRef.current) return { success: true, skipped: true };
    isFetchingRef.current = true;
    setIsSyncing(true);
    try {
      const res = await taskService.getTasks();
      if (!res.success) {
        return { success: false, error: res.error || 'Sync failed' };
      }

      const rows = res.data;
      if (Array.isArray(rows) && rows.length > 0) {
        const liveTasks = rows.map((r) => mapRow(r));
        setTasks(liveTasks);
        try {
          localStorage.setItem('afiya_tasks_v2', JSON.stringify(liveTasks));
        } catch {}
        setLastSyncTime(new Date());
        return { success: true, count: liveTasks.length };
      }

      setTasks([]);
      setLastSyncTime(new Date());
      return { success: true, count: 0 };
    } catch (err) {
      return { success: false, error: err.message };
    } finally {
      isFetchingRef.current = false;
      setIsSyncing(false);
    }
  }, []);

  useEffect(() => {
    fetchTasksFromSupabase();

    const intervalId = setInterval(() => {
      if (document.visibilityState === 'visible') {
        fetchTasksFromSupabase();
      }
    }, AUTO_SYNC_INTERVAL_MS);

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        fetchTasksFromSupabase();
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      clearInterval(intervalId);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [fetchTasksFromSupabase]);

  useEffect(() => {
    try {
      localStorage.setItem('afiya_tasks_v2', JSON.stringify(tasks));
    } catch {}
  }, [tasks]);

  const updateTaskStatus = async (id, newStatus) => {
    const previousTask = tasks.find((t) => t.id === id);
    setTasks((prev) => prev.map((t) => (t.id === id ? { ...t, status: newStatus } : t)));

    const res = await taskService.updateStatus(id, newStatus);
    if (!res.success && previousTask) {
      setTasks((prev) => prev.map((t) => (t.id === id ? previousTask : t)));
      console.warn('[TaskContext] PATCH status failed, rolled back:', res.error);
      return { success: false, error: res.error };
    }
    return { success: true };
  };

  const addTask = async (newTask) => {
    if (newTask.savedInDb) {
      await fetchTasksFromSupabase();
      return { success: true, synced: true };
    }

    const res = await appointmentService.bookAppointment(newTask);
    if (res && res.success && res.task) {
      const mapped = mapRow(res.task, res.doctorName);
      setTasks((prev) => [mapped, ...prev.filter((t) => t.id !== mapped.id)]);
      return { success: true, task: mapped, doctorName: res.doctorName };
    }

    if (res && (res.code === '23505' || res.status === 409)) {
      return { success: false, conflict: true, error: res.error };
    }

    return { success: false, conflict: false, error: res?.error || 'تعذر حفظ الموعد في قاعدة البيانات' };
  };

  const resetTasks = () => {
    setTasks([]);
    try {
      localStorage.removeItem('afiya_tasks_v2');
    } catch {}
  };

  return (
    <TaskContext.Provider
      value={{
        tasks,
        addTask,
        updateTaskStatus,
        resetTasks,
        fetchTasksFromSupabase,
        isSyncing,
        lastSyncTime,
      }}
    >
      {children}
    </TaskContext.Provider>
  );
}

export function useTasks() {
  const ctx = useContext(TaskContext);
  if (!ctx) throw new Error('useTasks must be used within a TaskProvider');
  return ctx;
}
