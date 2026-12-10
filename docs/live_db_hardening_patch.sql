DO $$
BEGIN
    IF to_regprocedure('public.norm_phone(text)') IS NULL
       OR to_regprocedure('public.norm_digits(text)') IS NULL
       OR to_regprocedure('public.fmt_visit_date(text, timestamp with time zone)') IS NULL
       OR to_regprocedure('public.fmt_visit_time(text)') IS NULL THEN
        RAISE EXCEPTION 'Missing prerequisite booking_validation functions (norm_phone, norm_digits, fmt_visit_date, fmt_visit_time). Run booking_validation.sql first.';
    END IF;
END $$;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE INDEX IF NOT EXISTS idx_clinics_active_spec ON public.clinics USING btree (is_active, specialty_code);
CREATE INDEX IF NOT EXISTS idx_doctors_clinic_active ON public.doctors USING btree (clinic_id, is_active);
CREATE INDEX IF NOT EXISTS idx_doctors_specialty_active ON public.doctors USING btree (specialty_code, is_active);
CREATE INDEX IF NOT EXISTS idx_tasks_specialty_status ON public.tasks USING btree (specialty, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_national_id ON public.tasks USING btree (national_id) WHERE (national_id IS NOT NULL);

DELETE FROM public.knowledge_base a
USING public.knowledge_base b
WHERE a.id > b.id
  AND a.question_ar = b.question_ar;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'unique_knowledge_question_ar'
    ) THEN
        ALTER TABLE public.knowledge_base
            ADD CONSTRAINT unique_knowledge_question_ar UNIQUE (question_ar);
    END IF;
END $$;

DROP POLICY IF EXISTS "Allow full access on clinics" ON public.clinics;
DROP POLICY IF EXISTS "Allow public read active clinics" ON public.clinics;
CREATE POLICY "Allow public read active clinics" ON public.clinics
    FOR SELECT USING (is_active = true OR auth.role() IN ('authenticated', 'service_role'));
DROP POLICY IF EXISTS "Allow authenticated write clinics" ON public.clinics;
CREATE POLICY "Allow authenticated write clinics" ON public.clinics
    FOR ALL USING (auth.role() IN ('authenticated', 'service_role'))
    WITH CHECK (auth.role() IN ('authenticated', 'service_role'));

DROP POLICY IF EXISTS "Allow full access on doctors" ON public.doctors;
DROP POLICY IF EXISTS "Allow public read active doctors" ON public.doctors;
CREATE POLICY "Allow public read active doctors" ON public.doctors
    FOR SELECT USING (is_active = true OR auth.role() IN ('authenticated', 'service_role'));
DROP POLICY IF EXISTS "Allow authenticated write doctors" ON public.doctors;
CREATE POLICY "Allow authenticated write doctors" ON public.doctors
    FOR ALL USING (auth.role() IN ('authenticated', 'service_role'))
    WITH CHECK (auth.role() IN ('authenticated', 'service_role'));

ALTER TABLE public.admin_users
    ADD COLUMN IF NOT EXISTS failed_attempts INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS locked_until TIMESTAMP WITH TIME ZONE;

DROP POLICY IF EXISTS "Allow public read access on admin_users" ON public.admin_users;
DROP POLICY IF EXISTS "Allow public insert access on admin_users" ON public.admin_users;
DROP POLICY IF EXISTS "Allow public update access on admin_users" ON public.admin_users;
DROP POLICY IF EXISTS "Allow public delete access on admin_users" ON public.admin_users;
DROP POLICY IF EXISTS "Restrict admin_users to service_role" ON public.admin_users;
CREATE POLICY "Restrict admin_users to service_role" ON public.admin_users
    FOR ALL USING (auth.role() = 'service_role')
    WITH CHECK (auth.role() = 'service_role');

UPDATE public.admin_users
SET password = crypt(password, gen_salt('bf'))
WHERE password IS NOT NULL
  AND password NOT LIKE '$2%';

CREATE TABLE IF NOT EXISTS public.admin_sessions (
    token_hash TEXT PRIMARY KEY,
    admin_id UUID NOT NULL REFERENCES public.admin_users(id) ON DELETE CASCADE,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    revoked BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires ON public.admin_sessions (expires_at);

ALTER TABLE public.admin_sessions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Restrict admin_sessions to service_role" ON public.admin_sessions;
CREATE POLICY "Restrict admin_sessions to service_role" ON public.admin_sessions
    FOR ALL USING (auth.role() = 'service_role')
    WITH CHECK (auth.role() = 'service_role');

CREATE OR REPLACE FUNCTION public.verify_admin_session(p_session_token TEXT)
RETURNS UUID AS $$
DECLARE
    v_admin_id UUID;
    v_token_hash TEXT;
BEGIN
    IF p_session_token IS NULL OR btrim(p_session_token) = '' THEN
        RAISE EXCEPTION 'Unauthorized: missing session token' USING ERRCODE = '42501';
    END IF;

    v_token_hash := encode(digest(btrim(p_session_token), 'sha256'), 'hex');

    SELECT s.admin_id INTO v_admin_id
    FROM public.admin_sessions s
    JOIN public.admin_users u ON u.id = s.admin_id
    WHERE s.token_hash = v_token_hash
      AND s.revoked = false
      AND s.expires_at > CURRENT_TIMESTAMP
      AND u.is_active = true
    LIMIT 1;

    IF v_admin_id IS NULL THEN
        RAISE EXCEPTION 'Unauthorized: invalid or expired session token' USING ERRCODE = '42501';
    END IF;

    RETURN v_admin_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

CREATE OR REPLACE FUNCTION public.authenticate_admin(
    p_email TEXT,
    p_password TEXT
)
RETURNS JSONB AS $$
DECLARE
    v_user public.admin_users%ROWTYPE;
    v_valid BOOLEAN := false;
    v_attempts INT;
    v_raw_token TEXT;
    v_token_hash TEXT;
    v_expires_at TIMESTAMP WITH TIME ZONE;
BEGIN
    SELECT * INTO v_user
    FROM public.admin_users
    WHERE lower(email) = lower(trim(p_email))
    LIMIT 1;

    IF v_user.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'البريد الإلكتروني أو كلمة المرور غير صحيحة');
    END IF;

    IF v_user.is_active = false THEN
        RETURN jsonb_build_object('success', false, 'error', 'هذا الحساب معطل مؤقتاً، يرجى مراجعة إدارة العيادة');
    END IF;

    IF v_user.locked_until IS NOT NULL AND v_user.locked_until > CURRENT_TIMESTAMP THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'تم قفل الحساب مؤقتاً لمدة 15 دقيقة بسبب تكرار المحاولات الخاطئة'
        );
    END IF;

    IF v_user.password LIKE '$2%' THEN
        v_valid := (v_user.password = crypt(trim(p_password), v_user.password));
    ELSE
        v_valid := (v_user.password = trim(p_password));
        IF v_valid THEN
            UPDATE public.admin_users
            SET password = crypt(trim(p_password), gen_salt('bf'))
            WHERE id = v_user.id;
        END IF;
    END IF;

    IF NOT v_valid THEN
        v_attempts := COALESCE(v_user.failed_attempts, 0) + 1;
        IF v_attempts >= 5 THEN
            UPDATE public.admin_users
            SET failed_attempts = 0,
                locked_until = CURRENT_TIMESTAMP + INTERVAL '15 minutes'
            WHERE id = v_user.id;
            RETURN jsonb_build_object(
                'success', false,
                'error', 'تم قفل الحساب لمدة 15 دقيقة لتجاوز الحد المسموح من المحاولات الخاطئة'
            );
        ELSE
            UPDATE public.admin_users
            SET failed_attempts = v_attempts
            WHERE id = v_user.id;
            RETURN jsonb_build_object(
                'success', false,
                'error', 'كلمة المرور غير صحيحة، يرجى المحاولة مجدداً'
            );
        END IF;
    END IF;

    UPDATE public.admin_users
    SET failed_attempts = 0,
        locked_until = NULL,
        last_login = CURRENT_TIMESTAMP
    WHERE id = v_user.id;

    DELETE FROM public.admin_sessions WHERE expires_at <= CURRENT_TIMESTAMP OR revoked = true;

    v_raw_token := encode(gen_random_bytes(32), 'hex');
    v_token_hash := encode(digest(v_raw_token, 'sha256'), 'hex');
    v_expires_at := CURRENT_TIMESTAMP + INTERVAL '8 hours';

    INSERT INTO public.admin_sessions (token_hash, admin_id, expires_at)
    VALUES (v_token_hash, v_user.id, v_expires_at);

    RETURN jsonb_build_object(
        'success', true,
        'session_token', v_raw_token,
        'expires_at', v_expires_at,
        'user', jsonb_build_object(
            'id', v_user.id,
            'email', v_user.email,
            'full_name', v_user.full_name,
            'full_name_en', v_user.full_name_en,
            'role', v_user.role,
            'role_en', v_user.role_en
        )
    );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

CREATE OR REPLACE FUNCTION public.logout_admin(p_session_token TEXT)
RETURNS JSONB AS $$
DECLARE
    v_token_hash TEXT;
BEGIN
    IF p_session_token IS NOT NULL AND btrim(p_session_token) <> '' THEN
        v_token_hash := encode(digest(btrim(p_session_token), 'sha256'), 'hex');
        UPDATE public.admin_sessions SET revoked = true WHERE token_hash = v_token_hash;
    END IF;
    RETURN jsonb_build_object('success', true);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

CREATE OR REPLACE FUNCTION public.check_slot_availability(
    p_specialty VARCHAR,
    p_preferred_date VARCHAR,
    p_preferred_time VARCHAR
)
RETURNS JSONB AS $$
DECLARE
    v_norm_date TEXT := public.fmt_visit_date(p_preferred_date, now());
    v_norm_time TEXT := public.fmt_visit_time(p_preferred_time);
    v_total_doctors INT;
    v_available_doctors INT;
BEGIN
    SELECT count(*) INTO v_total_doctors
    FROM public.doctors
    WHERE is_active = true AND lower(specialty_code) = lower(p_specialty);

    SELECT count(*) INTO v_available_doctors
    FROM public.doctors d
    WHERE d.is_active = true
      AND lower(d.specialty_code) = lower(p_specialty)
      AND NOT EXISTS (
          SELECT 1 FROM public.tasks t
          WHERE t.doctor_id = d.id
            AND t.preferred_date = v_norm_date
            AND t.preferred_time = v_norm_time
            AND COALESCE(t.status, 'New') <> 'Cancelled'
      );

    RETURN jsonb_build_object(
        'specialty', p_specialty,
        'preferred_date', v_norm_date,
        'preferred_time', v_norm_time,
        'total_doctors', v_total_doctors,
        'available_doctors', v_available_doctors,
        'is_available', v_available_doctors > 0
    );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP FUNCTION IF EXISTS public.admin_list_doctors(text);
CREATE OR REPLACE FUNCTION public.admin_list_doctors(p_session_token TEXT)
RETURNS JSONB AS $$
BEGIN
    PERFORM public.verify_admin_session(p_session_token);

    RETURN COALESCE(
        (
            SELECT jsonb_agg(row_to_json(d_row))
            FROM (
                SELECT d.*, jsonb_build_object('name', c.name, 'name_en', c.name_en) AS clinics
                FROM public.doctors d
                LEFT JOIN public.clinics c ON c.id = d.clinic_id
                ORDER BY d.name ASC
            ) d_row
        ),
        '[]'::jsonb
    );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP FUNCTION IF EXISTS public.admin_toggle_doctor(text, uuid, boolean);
CREATE OR REPLACE FUNCTION public.admin_toggle_doctor(p_session_token TEXT, p_doctor_id UUID, p_is_active BOOLEAN)
RETURNS JSONB AS $$
DECLARE
    v_doc public.doctors%ROWTYPE;
BEGIN
    PERFORM public.verify_admin_session(p_session_token);

    UPDATE public.doctors SET is_active = p_is_active WHERE id = p_doctor_id RETURNING * INTO v_doc;
    IF v_doc.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'Doctor not found');
    END IF;
    RETURN jsonb_build_object('success', true, 'doctor', to_jsonb(v_doc));
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP FUNCTION IF EXISTS public.admin_add_doctor(text, uuid, varchar, varchar, varchar, varchar, varchar, varchar, boolean);
CREATE OR REPLACE FUNCTION public.admin_add_doctor(
    p_session_token TEXT,
    p_clinic_id UUID,
    p_name VARCHAR,
    p_name_en VARCHAR,
    p_title VARCHAR,
    p_title_en VARCHAR,
    p_specialty_code VARCHAR,
    p_specialty_ar VARCHAR,
    p_is_active BOOLEAN DEFAULT true
)
RETURNS JSONB AS $$
DECLARE
    v_doc public.doctors%ROWTYPE;
BEGIN
    PERFORM public.verify_admin_session(p_session_token);

    INSERT INTO public.doctors (clinic_id, name, name_en, title, title_en, specialty_code, specialty_ar, is_active)
    VALUES (p_clinic_id, p_name, p_name_en, p_title, p_title_en, p_specialty_code, p_specialty_ar, p_is_active)
    RETURNING * INTO v_doc;

    RETURN jsonb_build_object('success', true, 'doctor', to_jsonb(v_doc));
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP FUNCTION IF EXISTS public.purge_patient_records(text, text);
CREATE OR REPLACE FUNCTION public.purge_patient_records(
    p_session_token TEXT,
    p_identifier TEXT
)
RETURNS JSONB AS $$
DECLARE
    v_deleted INT := 0;
    v_clean TEXT := trim(p_identifier);
    v_phone TEXT := public.norm_phone(p_identifier);
    v_nid TEXT := public.norm_digits(p_identifier);
BEGIN
    PERFORM public.verify_admin_session(p_session_token);

    IF v_clean IS NULL OR v_clean = '' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Identifier is required');
    END IF;

    DELETE FROM public.tasks
    WHERE id = v_clean
       OR (v_phone <> '' AND public.norm_phone(phone) = v_phone)
       OR (v_nid <> '' AND public.norm_digits(national_id) = v_nid);

    GET DIAGNOSTICS v_deleted = ROW_COUNT;

    RETURN jsonb_build_object('success', true, 'mode', 'deleted', 'deleted_count', v_deleted);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;
