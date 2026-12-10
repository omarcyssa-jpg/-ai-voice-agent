import React, { useState, useEffect, useRef } from 'react';
import '../../client-voice.css';
import { useTasks } from '../context/TaskContext.jsx';
import { getVoiceAgentT } from '../i18n/voiceAgentTranslations';
import {
  saveCallTurn,
  updateLastUserTurnText,
  linkCallRecording,
} from '../services/callRecordingStore.js';

const VOICE_PROXY_URL = '/api/voice';
const VOICE_REQUEST_TIMEOUT_MS = 90000;

function createSessionId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `sess-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export async function sendVoiceToAgent(audioBlob, sessionId) {
  const formData = new FormData();
  formData.append('data', audioBlob, 'voice.webm');
  formData.append('sessionId', sessionId);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VOICE_REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(VOICE_PROXY_URL, {
      method: 'POST',
      body: formData,
      signal: controller.signal,
    });

    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export default function ClientVoiceAgent({ onNavigate }) {
  const { addTask } = useTasks();

  const [lang, setLang] = useState(() => localStorage.getItem('afiya_lang') || 'ar');
  const [state, setState] = useState('consent');
  const [waveHeights, setWaveHeights] = useState(Array(18).fill(10));
  const [liveMessages, setLiveMessages] = useState([]);
  const [liveTranscript, setLiveTranscript] = useState('');
  const [voiceError, setVoiceError] = useState(null);
  const [isOnline, setIsOnline] = useState(() => (typeof navigator !== 'undefined' ? navigator.onLine : true));
  const [clientToast, setClientToast] = useState('');
  const [clientToastVisible, setClientToastVisible] = useState(false);

  const toastRef = useRef(null);
  const waveTimer = useRef(null);
  const mediaRecorderRef = useRef(null);
  const audioChunksRef = useRef([]);
  const mediaStreamRef = useRef(null);
  const activeAudioRef = useRef(null);
  const activeBlobUrlRef = useRef(null);
  const audioContextRef = useRef(null);
  const activeSourceNodeRef = useRef(null);
  const speechRecRef = useRef(null);
  const finalTranscriptRef = useRef('');
  const interimTranscriptRef = useRef('');
  const holdTimerRef = useRef(null);
  const isHoldingRef = useRef(false);
  const justStoppedByHoldRef = useRef(false);
  const isStartingMicRef = useRef(false);
  const stateRef = useRef(state);
  const liveMessagesRef = useRef(liveMessages);
  const chatScrollRef = useRef(null);
  const sessionIdRef = useRef(createSessionId());

  stateRef.current = state;
  liveMessagesRef.current = liveMessages;

  const showClientToast = (msg) => {
    setClientToast(msg);
    setClientToastVisible(true);
    clearTimeout(toastRef.current);
    toastRef.current = setTimeout(() => setClientToastVisible(false), 4500);
  };

  const t = getVoiceAgentT(lang);
  const ui = t.ui;
  const isAr = lang === 'ar';

  useEffect(() => {
    localStorage.setItem('afiya_lang', lang);
    document.documentElement.setAttribute('dir', isAr ? 'rtl' : 'ltr');
    document.documentElement.setAttribute('lang', lang);
  }, [lang, isAr]);

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => {
      setIsOnline(false);
      setVoiceError({
        title: isAr ? 'انقطع الاتصال بالإنترنت' : 'Internet Connection Lost',
        message: isAr
          ? 'تم فصل الشبكة. تحقق من اتصال الإنترنت لإرسال واستقبال الصوت.'
          : 'Network is offline. Check your internet connection to send and receive voice.',
      });
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [isAr]);

  useEffect(() => {
    if (chatScrollRef.current) {
      chatScrollRef.current.scrollTop = chatScrollRef.current.scrollHeight;
    }
  }, [liveMessages, liveTranscript, voiceError, state]);

  useEffect(() => {
    if (state === 'listening' || state === 'speaking') {
      waveTimer.current = setInterval(() => {
        setWaveHeights(Array.from({ length: 18 }, () => Math.floor(Math.random() * 26) + 6));
      }, 100);
    } else {
      clearInterval(waveTimer.current);
    }
    return () => clearInterval(waveTimer.current);
  }, [state]);

  useEffect(() => {
    return () => {
      clearTimeout(holdTimerRef.current);
      clearTimeout(toastRef.current);
      stopSpeechRecognition();
      stopActiveAudio();
      if (mediaStreamRef.current) {
        mediaStreamRef.current.getTracks().forEach((track) => track.stop());
      }
    };
  }, []);

  const reportVoiceError = (title, message, options = {}) => {
    setVoiceError({
      title,
      message,
      canRetryMic: Boolean(options.canRetryMic),
    });
    showClientToast(message || title);
  };

  const stopSpeechRecognition = () => {
    if (speechRecRef.current) {
      try {
        speechRecRef.current.onresult = null;
        speechRecRef.current.onerror = null;
        speechRecRef.current.onend = null;
        speechRecRef.current.stop();
      } catch {
        // Ignore cleanup errors
      }
      speechRecRef.current = null;
    }
  };

  const startSpeechRecognition = () => {
    finalTranscriptRef.current = '';
    interimTranscriptRef.current = '';
    setLiveTranscript('');

    const SpeechRec =
      typeof window !== 'undefined' &&
      (window.SpeechRecognition || window.webkitSpeechRecognition);
    if (!SpeechRec) return;

    try {
      const rec = new SpeechRec();
      rec.lang = isAr ? 'ar-SA' : 'en-US';
      rec.continuous = true;
      rec.interimResults = true;

      rec.onresult = (event) => {
        let finalStr = '';
        let interimStr = '';
        for (let i = 0; i < event.results.length; i++) {
          const chunk = event.results[i][0]?.transcript || '';
          if (event.results[i].isFinal) {
            finalStr += (finalStr ? ' ' : '') + chunk;
          } else {
            interimStr += (interimStr ? ' ' : '') + chunk;
          }
        }
        finalTranscriptRef.current = finalStr.trim();
        interimTranscriptRef.current = interimStr.trim();
        const combined = [finalTranscriptRef.current, interimTranscriptRef.current]
          .filter(Boolean)
          .join(' ')
          .trim();
        setLiveTranscript(combined);
      };

      rec.onerror = () => {
        // Non-fatal: MediaRecorder + server Whisper still work
      };

      rec.start();
      speechRecRef.current = rec;
    } catch {
      speechRecRef.current = null;
    }
  };

  const stopActiveAudio = () => {
    if (activeAudioRef.current) {
      activeAudioRef.current.pause();
      activeAudioRef.current.currentTime = 0;
      activeAudioRef.current = null;
    }
    if (activeSourceNodeRef.current) {
      try {
        activeSourceNodeRef.current.stop();
      } catch {}
      activeSourceNodeRef.current = null;
    }
    if (activeBlobUrlRef.current) {
      URL.revokeObjectURL(activeBlobUrlRef.current);
      activeBlobUrlRef.current = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  };

  const createWavHeader = (dataLength, sampleRate = 24000, numChannels = 1, bitsPerSample = 16) => {
    const buffer = new ArrayBuffer(44);
    const view = new DataView(buffer);
    const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
    const blockAlign = numChannels * (bitsPerSample / 8);

    const writeString = (offset, string) => {
      for (let i = 0; i < string.length; i++) view.setUint8(offset + i, string.charCodeAt(i));
    };

    writeString(0, 'RIFF');
    view.setUint32(4, 36 + dataLength, true);
    writeString(8, 'WAVE');
    writeString(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, numChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, byteRate, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bitsPerSample, true);
    writeString(36, 'data');
    view.setUint32(40, dataLength, true);

    return new Uint8Array(buffer);
  };

  const decodeAudioPayload = (rawPayload, sampleRate = 24000) => {
    if (!rawPayload || typeof rawPayload !== 'string') return null;

    const cleanStr = rawPayload
      .replace(/^data:audio\/[^;]+;base64,/, '')
      .replace(/[\r\n\s]+/g, '');

    let binaryStr;
    try {
      if (!cleanStr || cleanStr.length < 100 || cleanStr.startsWith('=') || cleanStr.includes('$(')) {
        return null;
      }
      binaryStr = window.atob(cleanStr);
    } catch {
      return null;
    }

    const len = binaryStr.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = binaryStr.charCodeAt(i);

    const isRiffWav =
      bytes.length > 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x41 &&
      bytes[10] === 0x56 &&
      bytes[11] === 0x45;

    if (isRiffWav) {
      try {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const chunkSize = view.getUint32(4, true);
        const dataChunkSize = view.byteLength >= 44 ? view.getUint32(40, true) : 0;
        if (dataChunkSize === 0 || chunkSize === 0 || dataChunkSize > bytes.length) {
          view.setUint32(4, bytes.length - 8, true);
          view.setUint32(40, bytes.length - 44, true);
        }
      } catch {}
      return { blob: new Blob([bytes], { type: 'audio/wav' }), mime: 'audio/wav', rawBytes: bytes };
    }

    const wavHeader = createWavHeader(bytes.length, sampleRate, 1, 16);
    const fullWav = new Uint8Array(wavHeader.length + bytes.length);
    fullWav.set(wavHeader, 0);
    fullWav.set(bytes, wavHeader.length);

    return {
      blob: new Blob([fullWav], { type: 'audio/wav' }),
      mime: 'audio/wav',
      rawBytes: bytes,
      isSynthesizedPcm: true,
    };
  };

  const playViaWebAudioContext = async (rawBytes) => {
    try {
      if (!audioContextRef.current) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        audioContextRef.current = new AudioCtx();
      }
      const ctx = audioContextRef.current;
      if (ctx.state === 'suspended') await ctx.resume();

      try {
        const audioBuffer = await ctx.decodeAudioData(rawBytes.buffer.slice(0));
        const source = ctx.createBufferSource();
        source.buffer = audioBuffer;
        source.connect(ctx.destination);
        activeSourceNodeRef.current = source;
        setState('speaking');
        source.onended = () => {
          setState('ready');
          activeSourceNodeRef.current = null;
        };
        source.start(0);
      } catch {
        const numSamples = Math.floor(rawBytes.length / 2);
        const int16 = new Int16Array(rawBytes.buffer, rawBytes.byteOffset, numSamples);
        const pcmBuffer = ctx.createBuffer(1, numSamples, 24000);
        const channel = pcmBuffer.getChannelData(0);
        for (let i = 0; i < numSamples; i++) channel[i] = int16[i] / 32768.0;
        const pcmSource = ctx.createBufferSource();
        pcmSource.buffer = pcmBuffer;
        pcmSource.connect(ctx.destination);
        activeSourceNodeRef.current = pcmSource;
        setState('speaking');
        pcmSource.onended = () => {
          setState('ready');
          activeSourceNodeRef.current = null;
        };
        pcmSource.start(0);
      }
    } catch (err) {
      reportVoiceError(
        isAr ? 'فشل تشغيل الصوت' : 'Audio Playback Error',
        `${ui.directAudioError}${err?.message ? ` (${err.message})` : ''}`
      );
      setState('ready');
    }
  };

  const playAiVoiceReply = async (audioData) => {
    stopActiveAudio();

    if (!audioData) {
      reportVoiceError(
        isAr ? 'لا يوجد رد صوتي' : 'Missing Voice Audio',
        ui.noAudioReceived
      );
      setState('ready');
      return;
    }

    try {
      if (typeof audioData === 'string' && (audioData.startsWith('http://') || audioData.startsWith('https://'))) {
        const audio = new Audio(audioData);
        activeAudioRef.current = audio;
        audio.onplay = () => setState('speaking');
        audio.onended = () => {
          setState('ready');
          activeAudioRef.current = null;
        };
        audio.onerror = () => {
          reportVoiceError(
            isAr ? 'فشل تشغيل رابط الصوت' : 'Audio URL Playback Failed',
            ui.failedPlayUrl
          );
          setState('ready');
        };
        await audio.play();
        return;
      }

      const decoded = decodeAudioPayload(audioData, 24000);
      if (!decoded || !decoded.blob) {
        throw new Error(isAr ? 'بيانات الصوت المستلمة غير صالحة أو تالفة' : 'Invalid or corrupted audio payload');
      }

      const blobUrl = URL.createObjectURL(decoded.blob);
      activeBlobUrlRef.current = blobUrl;

      const audio = new Audio(blobUrl);
      activeAudioRef.current = audio;

      audio.onplay = () => setState('speaking');
      audio.onended = () => {
        setState('ready');
        activeAudioRef.current = null;
        if (activeBlobUrlRef.current) {
          URL.revokeObjectURL(activeBlobUrlRef.current);
          activeBlobUrlRef.current = null;
        }
      };

      audio.onerror = async () => {
        await playViaWebAudioContext(decoded.rawBytes);
      };

      try {
        await audio.play();
      } catch {
        await playViaWebAudioContext(decoded.rawBytes);
      }
    } catch (err) {
      reportVoiceError(
        isAr ? 'فشل تشغيل الرد الصوتي' : 'Voice Playback Error',
        `${ui.failedPlayGemini}${err?.message ? `: ${err.message}` : ''}`
      );
      setState('ready');
    }
  };

  const describeHttpFailure = (status, bodyText) => {
    let parsed = null;
    try {
      parsed = bodyText ? JSON.parse(bodyText) : null;
    } catch {
      parsed = null;
    }
    const serverMsg = parsed?.message || parsed?.error || (bodyText ? bodyText.slice(0, 220) : '');

    if (status === 401 || status === 403) {
      return {
        title: isAr ? 'رفض مفتاح الحماية (403/401)' : `Authentication Rejected (HTTP ${status})`,
        message: isAr
          ? `فشل التحقق من مفتاح API بين الخادم الوسيط و n8n: ${serverMsg || 'تأكد من تطابق مفتاح N8N_API_KEY في server/.env مع إعدادات Header Auth في n8n'}`
          : `API key verification failed between proxy and n8n: ${serverMsg || 'Check N8N_API_KEY in server/.env matches n8n Header Auth'}`,
      };
    }
    if (status === 404) {
      return {
        title: isAr ? 'رابط الـ Webhook غير موجود (404)' : 'Webhook Not Found (HTTP 404)',
        message: isAr
          ? `لم يتم العثور على Webhook في n8n أو أن الـ Workflow غير مفعّل (Active): ${serverMsg || 'تأكد من تفعيل سير العمل في n8n'}`
          : `n8n webhook not found or workflow inactive: ${serverMsg || 'Ensure the n8n workflow is Active'}`,
      };
    }
    if (status === 500 && !serverMsg) {
      return {
        title: isAr ? 'الخادم الوسيط (Proxy) متوقف' : 'Backend Voice Proxy Unavailable',
        message: isAr
          ? 'تعذر الوصول إلى الخادم الوسيط على المنفذ 3001 (HTTP 500). شغّل الخادم بالأمر: npm run proxy'
          : 'Cannot reach backend voice proxy on port 3001 (HTTP 500). Start it with: npm run proxy',
      };
    }
    if (status === 502 || status === 503) {
      return {
        title: isAr ? `تعذر الاتصال بخادم n8n (HTTP ${status})` : `Backend Connection Error (HTTP ${status})`,
        message:
          serverMsg ||
          (isAr
            ? 'تعذر وصول الخادم الوسيط إلى n8n. تأكد من تشغيل n8n على المنفذ 5678.'
            : 'Proxy could not reach n8n upstream. Verify n8n is running on port 5678.'),
      };
    }
    if (status === 504) {
      return {
        title: isAr ? 'انتهت مهلة الخادم (504)' : 'Gateway Timeout (HTTP 504)',
        message: serverMsg || (isAr ? 'استغرق الخادم وقتاً أطول من المتوقع للرد.' : 'Server took too long to respond.'),
      };
    }
    return {
      title: isAr ? `خطأ من خادم الصوت (HTTP ${status})` : `Voice Server Error (HTTP ${status})`,
      message: serverMsg || `${ui.n8nConnectionFailed} (HTTP ${status})`,
    };
  };

  const sendVoiceToN8n = async (audioBlob, spokenText = '') => {
    if (stateRef.current === 'processing') return;
    if (!audioBlob || audioBlob.size < 800) {
      reportVoiceError(
        isAr ? 'التسجيل الصوتي قصير جداً' : 'Recording Too Short',
        ui.recordingTooShort
      );
      setState('ready');
      return;
    }

    setVoiceError(null);
    const timeString = new Date().toLocaleTimeString(isAr ? 'ar-SA' : 'en-US', {
      hour: '2-digit',
      minute: '2-digit',
    });

    const userMsgId = `usr-${Date.now()}`;
    const initialUserText = spokenText || ui.userVoiceSent;

    setLiveMessages((prev) => [
      ...prev,
      { id: userMsgId, role: 'user', text: initialUserText, time: timeString },
    ]);

    saveCallTurn({
      sessionId: sessionIdRef.current,
      role: 'user',
      text: spokenText || '',
      time: timeString,
      audioBlob,
    });

    setState('processing');
    const formData = new FormData();
    formData.append('data', audioBlob, 'speech.webm');
    formData.append('file', audioBlob, 'speech.webm');
    formData.append('lang', lang);
    formData.append('sessionId', sessionIdRef.current);

    let data = null;
    let requestError = null;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), VOICE_REQUEST_TIMEOUT_MS);

    try {
      const response = await fetch(VOICE_PROXY_URL, {
        method: 'POST',
        body: formData,
        signal: controller.signal,
      });

      const bodyText = await response.text();

      if (response.ok) {
        try {
          data = bodyText ? JSON.parse(bodyText) : null;
        } catch {
          requestError = {
            title: isAr ? 'استجابة غير صالحة من الخادم' : 'Invalid Server Response',
            message: isAr
              ? `أرجع الخادم رداً غير بصيغة JSON: ${bodyText.slice(0, 140)}`
              : `Server returned non-JSON response: ${bodyText.slice(0, 140)}`,
          };
        }
      } else {
        requestError = describeHttpFailure(response.status, bodyText);
      }
    } catch (err) {
      const isAbort = err?.name === 'AbortError';
      requestError = {
        title: isAbort
          ? isAr ? 'انتهت مهلة الاتصال بالخادم' : 'Request Timed Out'
          : isAr ? 'فشل الاتصال بالشبكة أو الخادم' : 'Network / Server Connection Failed',
        message: isAbort
          ? isAr
            ? 'انتهت مهلة الانتظار (90 ثانية) دون استجابة من الخادم الصوتي.'
            : 'Timed out after 90 seconds waiting for the voice server.'
          : isAr
            ? `تعذر إرسال الطلب الصوتي: ${err?.message || 'تحقق من تشغيل الخادم والإنترنت'}`
            : `Failed to send voice request: ${err?.message || 'Check server and network connection'}`,
        isTimeout: isAbort,
      };
    } finally {
      clearTimeout(timeoutId);
    }

    if (requestError || !data) {
      const errTitle = requestError?.title || (isAr ? 'تعذر الاتصال بخادم الصوت' : 'Voice Connection Error');
      const errMsg = requestError?.message || ui.n8nConnectionFailed;
      if (!spokenText) {
        setLiveMessages((prev) =>
          prev.map((m) => (m.id === userMsgId ? { ...m, text: ui.userVoiceNoText } : m))
        );
      }
      reportVoiceError(errTitle, errMsg);
      setState(requestError?.isTimeout ? 'timeout' : 'ready');
      return;
    }

    const serverUserText = (
      data.userText ||
      data.user_text ||
      data.userTranscript ||
      data.inputText ||
      data.text ||
      ''
    ).trim();

    const finalUserText = serverUserText || spokenText || ui.userVoiceNoText;
    setLiveMessages((prev) =>
      prev.map((m) => (m.id === userMsgId ? { ...m, text: finalUserText } : m))
    );
    if (serverUserText) {
      updateLastUserTurnText(sessionIdRef.current, serverUserText);
    }

    const replyText = (data.replyText || data.reply || data.output || '').trim();
    const validAudio = data.audio || null;

    const isUnevaluated =
      typeof validAudio === 'string' &&
      (validAudio.startsWith('=') || validAudio.includes('{{') || validAudio.includes('$('));
    if (isUnevaluated) {
      reportVoiceError(
        isAr ? 'خطأ في إعدادات n8n' : 'n8n Configuration Error',
        isAr
          ? 'تنبيه n8n: غيّر وضع الـ Webhook إلى Expression أو First Incoming Item'
          : 'n8n notice: switch Respond to Webhook to Expression mode'
      );
      setState('ready');
      return;
    }

    const aiTime = new Date().toLocaleTimeString(isAr ? 'ar-SA' : 'en-US', {
      hour: '2-digit',
      minute: '2-digit',
    });

    let updatedMessages = liveMessagesRef.current.map((m) =>
      m.id === userMsgId ? { ...m, text: finalUserText } : m
    );

    if (replyText) {
      const aiMsg = {
        id: `ai-${Date.now()}`,
        role: 'assistant',
        text: replyText,
        time: aiTime,
      };
      updatedMessages = [...updatedMessages, aiMsg];
      setLiveMessages(updatedMessages);
    }

    saveCallTurn({
      sessionId: sessionIdRef.current,
      role: 'assistant',
      text: replyText,
      time: aiTime,
      audioDataUrl: validAudio,
    });

    if (data.error === true || (typeof data.error === 'string' && data.error.trim())) {
      const serverErrMsg =
        typeof data.error === 'string'
          ? data.error
          : replyText || (isAr ? 'حدث خطأ داخل سير العمل الصوتي في n8n' : 'An error occurred in the n8n voice workflow');
      reportVoiceError(
        isAr ? 'خطأ من المساعد الصوتي' : 'Voice Workflow Error',
        serverErrMsg
      );
      setState('ready');
      return;
    }

    if (data.task) {
      const tsk = data.task;
      const transcriptPayload = updatedMessages.map((m) => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        text: m.text,
        time: m.time,
      }));

      const bookRes = await addTask({
        id: tsk.task_code || tsk.id || `TASK-${Math.floor(10000 + Math.random() * 9000)}`,
        savedInDb: !!tsk.saved_in_db || (!!tsk.id && !tsk.task_code),
        customer: tsk.customer_name || (isAr ? 'مراجع عيادات عافية' : 'Clinic Patient'),
        customerEn: tsk.customer_name_en || (isAr ? 'Clinic Patient' : tsk.customer_name),
        phone: tsk.phone || '',
        national_id: tsk.national_id || '',
        specialty: tsk.specialty || 'General',
        preferred_date: tsk.preferred_date || (isAr ? 'اليوم' : 'Today'),
        preferred_time: tsk.preferred_time || '',
        status: 'New',
        priority: 'urgent',
        type: 'Appointment',
        channel: 'web',
        request: tsk.request_details || replyText,
        transcript: transcriptPayload,
      });

      linkCallRecording({
        sessionId: sessionIdRef.current,
        phone: tsk.phone,
        customer: tsk.customer_name,
        taskId: bookRes?.task?.id || tsk.id,
      });

      if (bookRes && bookRes.conflict) {
        showClientToast(bookRes.error || (isAr ? 'تنبيه: هذا الموعد محجوز مسبقاً' : 'Slot already booked'));
      } else if (bookRes && !bookRes.success) {
        showClientToast(bookRes.error || (isAr ? 'تعذر حفظ الموعد في قاعدة البيانات' : 'Failed to save appointment'));
      } else {
        const docNote = bookRes?.doctorName ? ` (${bookRes.doctorName})` : '';
        showClientToast(
          isAr
            ? `تم تسجيل وتوثيق موعدك في النظام بنجاح${docNote}`
            : `Appointment successfully registered${docNote}`
        );
      }
    }

    if (!validAudio || data.tts_failed) {
      reportVoiceError(
        isAr ? 'تعذر توليد الصوت (TTS)' : 'Voice Synthesis Failed',
        (typeof data.error === 'string' && data.error) || ui.noAudioFromServer
      );
      setState('ready');
    } else {
      await playAiVoiceReply(validAudio);
    }
  };

  const describeMicError = (err) => {
    const name = err?.name || 'Error';
    const rawMsg = err?.message || '';

    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return isAr
        ? 'تم رفض إذن الميكروفون من المتصفح أو النظام. فعّل الميكروفون من أيقونة القفل بجانب الرابط ثم أعد المحاولة.'
        : 'Microphone permission was denied by browser or OS settings. Allow microphone access in site settings and retry.';
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return isAr
        ? 'لم يتم العثور على ميكروفون متصل بالجهاز. تأكد من توصيل الميكروفون أو تفعيله في إعدادات النظام.'
        : 'No microphone device found. Connect or enable a microphone in your system settings.';
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
      return isAr
        ? 'الميكروفون مشغول بتطبيق آخر أو تعذر الوصول إليه من النظام.'
        : 'Microphone is busy in another application or could not be accessed by hardware.';
    }
    if (name === 'SecurityError') {
      return isAr
        ? 'المتصفح منع الميكروفون لأسباب أمنية (يتطلب الاتصال عبر HTTPS أو localhost).'
        : 'Microphone blocked by browser security policy (requires HTTPS or localhost).';
    }
    if (name === 'OverconstrainedError') {
      return isAr
        ? 'إعدادات الصوت المطلوبة غير مدعومة من جهاز الميكروفون.'
        : 'Requested audio constraints are not supported by your microphone.';
    }
    return isAr
      ? `تعذر تشغيل الميكروفون (${name}${rawMsg ? `: ${rawMsg}` : ''})`
      : `Could not start microphone (${name}${rawMsg ? `: ${rawMsg}` : ''})`;
  };

  const startRecording = async () => {
    if (isStartingMicRef.current || stateRef.current === 'consent' || stateRef.current === 'processing') {
      return;
    }

    isStartingMicRef.current = true;
    stopActiveAudio();
    setVoiceError(null);

    if (typeof navigator === 'undefined' || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      const msg = isAr
        ? 'واجهة تسجيل الصوت غير متاحة في هذا المتصفح أو أن الصفحة لا تعمل عبر HTTPS / localhost.'
        : 'Audio recording API is unavailable in this browser or insecure origin (HTTPS / localhost required).';
      reportVoiceError(isAr ? 'الميكروفون غير مدعوم' : 'Microphone Unavailable', msg, { canRetryMic: true });
      setState('mic-denied');
      isStartingMicRef.current = false;
      return;
    }

    if (typeof MediaRecorder === 'undefined') {
      const msg = isAr
        ? 'المتصفح لا يدعم ميزة MediaRecorder لتسجيل الصوت.'
        : 'Your browser does not support MediaRecorder for audio capture.';
      reportVoiceError(isAr ? 'متصفح غير مدعوم' : 'Unsupported Browser', msg, { canRetryMic: true });
      setState('mic-denied');
      isStartingMicRef.current = false;
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;

      const mimeType = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : '';
      const mediaRecorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      mediaRecorderRef.current = mediaRecorder;
      audioChunksRef.current = [];

      mediaRecorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) audioChunksRef.current.push(event.data);
      };

      mediaRecorder.onerror = (event) => {
        const errDetail = event?.error?.message || event?.error?.name || 'Recorder error';
        stopSpeechRecognition();
        reportVoiceError(
          isAr ? 'خطأ أثناء تسجيل الصوت' : 'Audio Recording Error',
          isAr ? `حدث خطأ في مسجل الصوت: ${errDetail}` : `MediaRecorder error: ${errDetail}`,
          { canRetryMic: true }
        );
        setState('ready');
      };

      mediaRecorder.start();
      startSpeechRecognition();
      setState('listening');
    } catch (err) {
      const detail = describeMicError(err);
      reportVoiceError(t.micDeniedTitle, detail, { canRetryMic: true });
      setState('mic-denied');
    } finally {
      isStartingMicRef.current = false;
    }
  };

  const stopRecording = () => {
    if (stateRef.current !== 'listening') return;

    stopSpeechRecognition();
    const capturedText = [finalTranscriptRef.current, interimTranscriptRef.current]
      .filter(Boolean)
      .join(' ')
      .trim();
    setLiveTranscript('');

    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.onstop = () => {
        const audioBlob = new Blob(audioChunksRef.current, {
          type: mediaRecorderRef.current?.mimeType || 'audio/webm',
        });
        sendVoiceToN8n(audioBlob, capturedText);
      };
      mediaRecorderRef.current.stop();
    } else {
      setState('ready');
    }

    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((track) => track.stop());
      mediaStreamRef.current = null;
    }
  };

  const handleMicPointerDown = (e) => {
    if (e.button && e.button !== 0) return;
    clearTimeout(holdTimerRef.current);
    isHoldingRef.current = false;

    if (stateRef.current === 'ready' || stateRef.current === 'mic-denied' || stateRef.current === 'timeout') {
      holdTimerRef.current = setTimeout(() => {
        isHoldingRef.current = true;
        startRecording();
      }, 320);
    }
  };

  const handleMicPointerUp = () => {
    clearTimeout(holdTimerRef.current);
    if (isHoldingRef.current) {
      isHoldingRef.current = false;
      if (stateRef.current === 'listening') {
        justStoppedByHoldRef.current = true;
        stopRecording();
      }
    }
  };

  const handleMicButtonClick = () => {
    if (justStoppedByHoldRef.current) {
      justStoppedByHoldRef.current = false;
      return;
    }

    if (state === 'ready' || state === 'mic-denied' || state === 'timeout') {
      startRecording();
    } else if (state === 'listening') {
      stopRecording();
    } else if (state === 'speaking') {
      stopActiveAudio();
      setState('ready');
    } else if (state === 'processing') {
      showClientToast(ui.processingAudioMsg);
    }
  };

  const hasStatusError =
    !isOnline || state === 'mic-denied' || state === 'timeout' || Boolean(voiceError);

  const statusText = !isOnline
    ? isAr
      ? '• خطأ في الاتصال · لا يوجد اتصال بالإنترنت'
      : '• Connection Error · Offline'
    : voiceError && state === 'ready'
      ? `• ${isAr ? 'خطأ' : 'Error'}: ${voiceError.title}`
      : t.statusLines[state] || t.statusLines['ready'];

  return (
    <div className={`client-app-container ${isAr ? 'lang-ar' : ''}`} dir={isAr ? 'rtl' : 'ltr'}>
      <main className="app-device-frame">
        <nav className="client-header">
          <div className="client-brand">
            <div className="brand-text-col">
              <span className="brand-title">{t.brandTitle}</span>
              <span className="brand-sub">{t.brandSub}</span>
            </div>
            <div className="brand-icon-box">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 2v20M2 12h20M4.93 4.93l14.14 14.14M4.93 19.07L19.07 4.93" />
                <circle cx="18" cy="6" r="2" fill="currentColor" />
              </svg>
            </div>
          </div>

          <div className="header-right-tools">
            <a
              href="/admin"
              className="client-admin-link"
              title="Open Clinic Admin Dashboard"
              onClick={(e) => {
                if (onNavigate) {
                  e.preventDefault();
                  onNavigate('/admin');
                }
              }}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3">
                <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                <path d="M7 11V7a5 5 0 0 1 10 0v4" />
              </svg>
              <span>{t.adminLink}</span>
            </a>

            <div className="lang-pill">
              <button type="button" className={`lang-pill-btn ${isAr ? 'active' : ''}`} onClick={() => setLang('ar')}>
                العربية
              </button>
              <button type="button" className={`lang-pill-btn ${!isAr ? 'active' : ''}`} onClick={() => setLang('en')}>
                English
              </button>
            </div>
          </div>
        </nav>

        <div className="client-content">
          <div className="security-pill-row">
            <span className="security-pill">
              <span className="security-dot"></span>
              <span>{t.secureBadge}</span>
            </span>
          </div>

          <h1 className="welcome-headline">{t.welcomeHeadlines[state] || t.welcomeHeadlines['ready']}</h1>
          <p className="welcome-subtitle">{t.welcomeSubtitle}</p>

          <div className="chat-scroll-area" ref={chatScrollRef}>
            <div className="date-badge-divider">
              <span>{t.dateDivider}</span>
            </div>

            {liveMessages.length > 0 ? (
              <>
                {liveMessages.map((msg) => (
                  <div key={msg.id} className={msg.role === 'user' ? 'bubble-wrap-user' : 'bubble-wrap-ai'}>
                    <span className={msg.role === 'user' ? 'bubble-sender-user' : 'bubble-sender-ai'}>
                      {msg.role === 'user' ? ui.you : t.aiSender}
                    </span>
                    <div className={msg.role === 'user' ? 'bubble-card-user' : 'bubble-card-ai'}>
                      <p>{msg.text}</p>
                      <span className={msg.role === 'user' ? 'bubble-time-user' : 'bubble-time-ai'}>{msg.time}</span>
                    </div>
                  </div>
                ))}

                {state === 'processing' && (
                  <div className="bubble-wrap-ai">
                    <span className="bubble-sender-ai">{t.aiSender}</span>
                    <div className="bubble-card-ai" style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '10px 14px' }}>
                      <span className="spinner-ring" style={{ width: '14px', height: '14px', borderWidth: '2px', margin: 0 }}></span>
                      <p style={{ margin: 0, fontSize: '13px', color: '#0D7C66', fontWeight: 600 }}>
                        {ui.processingAudioMsg}
                      </p>
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div className="bubble-wrap-ai">
                <span className="bubble-sender-ai">{t.aiSender}</span>
                <div className="bubble-card-ai">
                  <p>
                    {isAr
                      ? 'أهلاً بك في عيادات عافية، معك المساعد الصوتي الذكي. اضغط على زر الميكروفون وتفضل بالحديث لحجز موعدك أو الاستفسار عن خدماتنا.'
                      : 'Welcome to Afiya Clinics! I am your AI Voice Assistant. Press the microphone button and speak to book an appointment or inquire about our services.'}
                  </p>
                  <span className="bubble-time-ai">
                    {new Date().toLocaleTimeString(isAr ? 'ar-SA' : 'en-US', { hour: '2-digit', minute: '2-digit' })}
                  </span>
                </div>
              </div>
            )}

            {state === 'listening' && (
              <div className="live-transcription-card">
                <span className="lt-badge">{ui.listeningLiveLabel}</span>
                <div className="lt-text">
                  {liveTranscript || (isAr ? 'تفضل بالحديث الآن...' : 'Speak now...')}
                  <span className="lt-cursor"></span>
                </div>
              </div>
            )}

            {voiceError && state !== 'mic-denied' && (
              <div className="voice-error-banner" role="alert">
                <div className="voice-error-banner-head">
                  <span className="voice-error-banner-title">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#DC2626" strokeWidth="2.3">
                      <circle cx="12" cy="12" r="10"></circle>
                      <line x1="12" y1="8" x2="12" y2="12"></line>
                      <line x1="12" y1="16" x2="12.01" y2="16"></line>
                    </svg>
                    <span>{voiceError.title}</span>
                  </span>
                </div>
                <p className="voice-error-banner-msg">{voiceError.message}</p>
                <div className="voice-error-banner-actions">
                  <button
                    type="button"
                    className="voice-error-btn-retry"
                    onClick={() => {
                      setVoiceError(null);
                      setState('ready');
                      startRecording();
                    }}
                  >
                    {ui.errorRetry}
                  </button>
                  <button
                    type="button"
                    className="voice-error-btn-dismiss"
                    onClick={() => setVoiceError(null)}
                  >
                    {ui.errorDismiss}
                  </button>
                </div>
              </div>
            )}

            {state === 'mic-denied' && (
              <div>
                <div className="state-alert-card error" role="alert">
                  <div className="alert-icon-wrap">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                      <line x1="1" y1="1" x2="23" y2="23"></line>
                      <path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6"></path>
                      <path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23"></path>
                      <line x1="12" y1="19" x2="12" y2="23"></line>
                      <line x1="8" y1="23" x2="16" y2="23"></line>
                    </svg>
                  </div>
                  <div className="alert-text-wrap">
                    <strong className="alert-title-strong">{voiceError?.title || t.micDeniedTitle}</strong>
                    <p className="alert-desc-sub">{voiceError?.message || t.micDeniedDesc}</p>
                  </div>
                </div>

                <div className="instructions-card">
                  <h3 className="instructions-title">{t.howToTitle}</h3>
                  <ol className="instructions-list">
                    {t.howToList.map((step, idx) => (
                      <li key={idx}>{step}</li>
                    ))}
                  </ol>
                  <span className="instructions-hint">{t.howToHint}</span>
                  <button
                    type="button"
                    className="btn-reload-page"
                    onClick={() => {
                      setVoiceError(null);
                      setState('ready');
                      startRecording();
                    }}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3">
                      <polyline points="23 4 23 10 17 10"></polyline>
                      <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path>
                    </svg>
                    <span>{t.reloadBtn}</span>
                  </button>
                </div>
              </div>
            )}

            {state === 'timeout' && (
              <div>
                <div className="timeout-card-block">
                  <div className="timeout-head">
                    <div className="alert-text-wrap">
                      <strong className="alert-title-strong">{voiceError?.title || t.timeoutTitle}</strong>
                      <p className="alert-desc-sub">{voiceError?.message || t.timeoutDesc}</p>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn-retry-conn"
                    onClick={() => {
                      setVoiceError(null);
                      setState('ready');
                    }}
                  >
                    <span>{t.retryBtn}</span>
                  </button>
                </div>
                <p className="timeout-footnote">{t.timeoutNote}</p>
              </div>
            )}
          </div>
        </div>

        <footer className="client-footer-control">
          <div className={`voice-status-line ${hasStatusError ? 'disconnected error' : ''}`}>
            <span className="dot"></span>
            <span>{statusText}</span>
          </div>

          {(state === 'listening' || state === 'speaking') && (
            <div className="waveform-bars-wrap">
              {waveHeights.map((h, i) => (
                <span key={i} className={`wave-bar ${state === 'speaking' ? 'speaking' : ''}`} style={{ height: `${h}px` }}></span>
              ))}
            </div>
          )}

          {state === 'processing' && <div className="spinner-ring"></div>}

          <div className="mic-btn-container">
            {state === 'listening' && (
              <>
                <div className="mic-ripple-ring"></div>
                <div className="mic-ripple-ring" style={{ animationDelay: '0.5s' }}></div>
              </>
            )}

            <button
              type="button"
              className={`mic-circle-btn ${state === 'mic-denied' || state === 'timeout' ? 'disabled' : ''} ${state === 'processing' ? 'processing' : ''}`}
              onPointerDown={handleMicPointerDown}
              onPointerUp={handleMicPointerUp}
              onPointerCancel={handleMicPointerUp}
              onClick={handleMicButtonClick}
              title={ui.micButtonTitle}
            >
              {state === 'speaking' ? (
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                  <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon>
                  <path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path>
                  <path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path>
                </svg>
              ) : state === 'mic-denied' || state === 'timeout' ? (
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#EF4444" strokeWidth="2.2">
                  <line x1="1" y1="1" x2="23" y2="23"></line>
                  <path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6"></path>
                  <path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23"></path>
                </svg>
              ) : (
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                  <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"></path>
                  <path d="M19 10v2a7 7 0 0 1-14 0v-2"></path>
                  <line x1="12" y1="19" x2="12" y2="23"></line>
                  <line x1="8" y1="23" x2="16" y2="23"></line>
                </svg>
              )}
            </button>
          </div>

          <h3 className="voice-action-heading">{t.actionHeadings[state] || t.actionHeadings['ready']}</h3>
          <p className="voice-action-subtext">{t.actionSubtexts[state] || t.actionSubtexts['ready']}</p>

          <a href="tel:0112345678" className="btn-direct-contact">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
              <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"></path>
            </svg>
            <span>{t.directContact}</span>
          </a>
          <span className="direct-contact-note">{t.directContactNote}</span>

          <div className="compliance-footer">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
            </svg>
            <span>{t.compliance}</span>
          </div>
        </footer>

        {state === 'consent' && (
          <div className="consent-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="consent-modal-title">
            <div className="consent-modal-card">
              <div className="consent-header-top">
                <div className="consent-shield-badge">
                  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                    <polyline points="9 12 11 14 15 10" />
                  </svg>
                </div>
                <div className="consent-pdpl-pill">
                  <span className="pdpl-dot"></span>
                  <span>{isAr ? 'نظام حماية البيانات السعودي (PDPL)' : 'Saudi PDPL Compliant'}</span>
                </div>
              </div>

              <h2 id="consent-modal-title" className="consent-title">{t.consentTitle}</h2>
              <p className="consent-sub">{t.consentSub}</p>
              <p className="consent-body">{t.consentBody}</p>

              <div className="consent-bullets-list">
                {t.consentBullets.map((b, i) => (
                  <div key={i} className="consent-bullet-item">
                    <div className="consent-bullet-icon-box">
                      {i === 0 ? (
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                          <rect x="2" y="2" width="20" height="8" rx="2" ry="2"></rect>
                          <rect x="2" y="14" width="20" height="8" rx="2" ry="2"></rect>
                          <line x1="6" y1="6" x2="6.01" y2="6"></line>
                          <line x1="6" y1="18" x2="6.01" y2="18"></line>
                        </svg>
                      ) : i === 1 ? (
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                          <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
                          <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
                        </svg>
                      ) : (
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>
                          <polyline points="9 12 11 14 15 10"></polyline>
                        </svg>
                      )}
                    </div>
                    <span className="consent-bullet-text">{b}</span>
                  </div>
                ))}
              </div>

              <div className="consent-actions-group">
                <button type="button" id="btn-agree-voice" className="btn-consent-agree" onClick={() => setState('ready')}>
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z" />
                    <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                    <line x1="12" y1="19" x2="12" y2="22" />
                  </svg>
                  <span>{t.agreeBtn}</span>
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    style={{ transform: isAr ? 'rotate(180deg)' : 'none', opacity: 0.85, marginInlineStart: 'auto' }}
                  >
                    <line x1="5" y1="12" x2="19" y2="12"></line>
                    <polyline points="12 5 19 12 12 19"></polyline>
                  </svg>
                </button>

                <button type="button" id="btn-disagree-voice" className="btn-consent-disagree" onClick={() => setState('exit')}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path>
                    <polyline points="16 17 21 12 16 7"></polyline>
                    <line x1="21" y1="12" x2="9" y2="12"></line>
                  </svg>
                  <span>{t.disagreeBtn}</span>
                </button>
              </div>

              <div className="consent-footer-link">
                <a
                  href="/privacy"
                  onClick={(e) => {
                    if (onNavigate) {
                      e.preventDefault();
                      onNavigate('/privacy');
                    }
                  }}
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                    <circle cx="12" cy="12" r="10"></circle>
                    <line x1="12" y1="16" x2="12" y2="12"></line>
                    <line x1="12" y1="8" x2="12.01" y2="8"></line>
                  </svg>
                  <span>{t.privacyLink}</span>
                </a>
              </div>
            </div>
          </div>
        )}

        {state === 'exit' && (
          <div className="consent-modal-backdrop" role="dialog" aria-modal="true">
            <div className="consent-modal-card exit-modal-card">
              <div className="exit-icon-wrap">
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#DC2626" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="10"></circle>
                  <line x1="15" y1="9" x2="9" y2="15"></line>
                  <line x1="9" y1="9" x2="15" y2="15"></line>
                </svg>
              </div>
              <h2 className="consent-title" style={{ textAlign: 'center' }}>{t.exitTitle}</h2>
              <p className="consent-body" style={{ textAlign: 'center', margin: '10px 0 20px', color: '#64748B' }}>{t.exitDesc}</p>
              <div className="consent-actions-group">
                <button type="button" className="btn-restart-consent" onClick={() => setState('consent')}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="1 4 1 10 7 10"></polyline>
                    <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"></path>
                  </svg>
                  <span>{t.restartBtn}</span>
                </button>
              </div>
            </div>
          </div>
        )}

        <div className="qa-toast" style={{ display: clientToastVisible ? 'flex' : 'none' }}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={voiceError ? '#F87171' : '#2DD4BF'} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            {voiceError ? (
              <>
                <circle cx="12" cy="12" r="10"></circle>
                <line x1="12" y1="8" x2="12" y2="12"></line>
                <line x1="12" y1="16" x2="12.01" y2="16"></line>
              </>
            ) : (
              <polyline points="20 6 9 17 4 12"></polyline>
            )}
          </svg>
          <span>{clientToast}</span>
        </div>
      </main>
    </div>
  );
}
