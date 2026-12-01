-- ============================================================================
-- MIGRATION 21: SAFE CANDIDATE SOFT DELETE (ARCHIVAL WITHOUT FINANCIAL DATA LOSS)
-- ============================================================================
-- Root Cause Fixed:
--   AdminCandidatesPage previously issued a physical DELETE on public.candidates.
--   Because public.score_ledger has ON DELETE CASCADE + an immutability trigger
--   (score_ledger_immutable_trigger -> prevent_score_ledger_mutation), physical
--   DELETE failed for any candidate with score history, and for candidates without
--   ledger rows it risked cascading deletes on votes and nullifying payments.candidate_id.
--
-- Solution:
--   1. Add is_deleted, deleted_at, deleted_by columns to public.candidates.
--   2. Revoke physical DELETE on public.candidates from PUBLIC, anon, authenticated.
--   3. Exclude is_deleted = true from public.public_candidates view and public RLS policy.
--   4. Create immutable public.candidate_admin_audit_log for archival audit trail.
--   5. Create SECURITY DEFINER RPC public.archive_candidate(uuid, text) with strict
--      admin_users authorization, idempotency, and zero mutation of financial/vote tables.
-- ============================================================================

BEGIN;

-- 1. Add soft-delete columns to public.candidates (backward-compatible defaults)
ALTER TABLE public.candidates
  ADD COLUMN IF NOT EXISTS is_deleted boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS deleted_by uuid NULL REFERENCES public.admin_users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS candidates_is_deleted_status_idx
  ON public.candidates (is_deleted, status);

-- 2. Prevent physical DELETE of candidates by non-superuser roles
REVOKE DELETE ON TABLE public.candidates FROM PUBLIC, anon, authenticated;

-- Grant anon SELECT on is_deleted ONLY so security_invoker=true on public_candidates
-- and the public RLS policy (status = 'active' AND is_deleted = false) can evaluate
-- without exposing any private score columns.
GRANT SELECT (is_deleted) ON TABLE public.candidates TO anon;

-- Ensure anon and authenticated cannot directly mutate soft-delete columns via table UPDATE
-- (all archival must flow through public.archive_candidate RPC)
-- Note: Migration 20 already scoped authenticated UPDATE to explicit profile columns only.

-- Prevent accidental reactivation of archived candidates through ordinary candidate editing
-- NOTE: Must be SECURITY INVOKER so current_user reflects the calling role (authenticated vs postgres).
CREATE OR REPLACE FUNCTION public.prevent_archived_candidate_reactivation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF OLD.is_deleted = true AND (NEW.is_deleted = false OR NEW.status = 'active') THEN
    IF current_user NOT IN ('postgres', 'supabase_admin') THEN
      RAISE EXCEPTION 'Archived candidates cannot be reactivated through ordinary editing.' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

ALTER FUNCTION public.prevent_archived_candidate_reactivation() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.prevent_archived_candidate_reactivation() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_prevent_archived_candidate_reactivation ON public.candidates;
CREATE TRIGGER trg_prevent_archived_candidate_reactivation
  BEFORE UPDATE ON public.candidates
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_archived_candidate_reactivation();

-- 3. Exclude archived candidates from public RLS policy and public_candidates view
DROP POLICY IF EXISTS "Public can view active candidates" ON public.candidates;
CREATE POLICY "Public can view active candidates"
  ON public.candidates FOR SELECT
  USING (status = 'active' AND is_deleted = false);

CREATE OR REPLACE VIEW public.public_candidates
WITH (security_invoker = true) AS
  SELECT
    id,
    name,
    slug,
    category,
    position,
    description,
    biography,
    vision,
    photo_url,
    status,
    current_score,
    candidate_type,
    person_one_name,
    person_two_name,
    person_one_photo_url,
    person_two_photo_url,
    display_name,
    created_at,
    updated_at
  FROM public.candidates
  WHERE status = 'active'
    AND is_deleted = false;

REVOKE ALL ON TABLE public.public_candidates FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.public_candidates TO anon, authenticated, service_role;

-- 4. Immutable administrative audit log for candidate archival/lifecycle actions
CREATE TABLE IF NOT EXISTS public.candidate_admin_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id uuid NOT NULL REFERENCES public.candidates(id) ON DELETE RESTRICT,
  action text NOT NULL CHECK (action IN ('ARCHIVE_CANDIDATE')),
  admin_user_id uuid REFERENCES public.admin_users(id) ON DELETE SET NULL,
  admin_email text,
  reason text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS candidate_admin_audit_log_candidate_idx
  ON public.candidate_admin_audit_log (candidate_id, created_at DESC);

ALTER TABLE public.candidate_admin_audit_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins can view candidate_admin_audit_log" ON public.candidate_admin_audit_log;
CREATE POLICY "Admins can view candidate_admin_audit_log"
  ON public.candidate_admin_audit_log FOR SELECT
  TO authenticated
  USING (EXISTS (SELECT 1 FROM public.admin_users WHERE admin_users.id = auth.uid()));

REVOKE ALL ON TABLE public.candidate_admin_audit_log FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.candidate_admin_audit_log TO authenticated, service_role;
GRANT INSERT ON TABLE public.candidate_admin_audit_log TO service_role;

CREATE OR REPLACE FUNCTION public.prevent_candidate_audit_log_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  RAISE EXCEPTION 'candidate_admin_audit_log is immutable and cannot be modified or deleted.';
END;
$function$;

ALTER FUNCTION public.prevent_candidate_audit_log_mutation() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.prevent_candidate_audit_log_mutation() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_candidate_admin_audit_log_immutable ON public.candidate_admin_audit_log;
CREATE TRIGGER trg_candidate_admin_audit_log_immutable
  BEFORE UPDATE OR DELETE ON public.candidate_admin_audit_log
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_candidate_audit_log_mutation();

-- 5. Admin-only, idempotent SECURITY DEFINER RPC for candidate archival
CREATE OR REPLACE FUNCTION public.archive_candidate(
  p_candidate_id uuid,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_role text := COALESCE(
    NULLIF(auth.role(), 'none'),
    CASE WHEN current_user IN ('postgres', 'service_role') AND session_user IN ('postgres', 'service_role') THEN 'service_role' ELSE 'none' END
  );
  v_auth_uid uuid := auth.uid();
  v_admin_rec record;
  v_cand record;
  v_now timestamptz := now();
  v_clean_reason text := NULLIF(trim(COALESCE(p_reason, '')), '');
BEGIN
  IF p_candidate_id IS NULL THEN
    RAISE EXCEPTION 'Candidate ID is required.';
  END IF;

  -- Strictly verify authorized admin (or trusted service_role)
  IF v_caller_role = 'service_role' OR session_user = 'service_role' THEN
    IF v_auth_uid IS NOT NULL THEN
      SELECT id, email INTO v_admin_rec FROM public.admin_users WHERE id = v_auth_uid;
    END IF;
  ELSE
    IF v_auth_uid IS NULL THEN
      RAISE EXCEPTION 'Forbidden: Authentication required to archive a candidate.' USING ERRCODE = '42501';
    END IF;

    SELECT id, email INTO v_admin_rec
    FROM public.admin_users
    WHERE id = v_auth_uid;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Forbidden: Only authorized administrators can archive candidates.' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Lock candidate row to prevent concurrent archival / status race conditions
  SELECT
    id,
    name,
    display_name,
    candidate_type,
    status,
    is_deleted,
    deleted_at,
    deleted_by,
    current_score,
    total_votes,
    paid_votes,
    bonus_votes,
    penalty_points
  INTO v_cand
  FROM public.candidates
  WHERE id = p_candidate_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Candidate not found.';
  END IF;

  -- Idempotent: if already archived, return cleanly without duplicating audit log
  IF v_cand.is_deleted THEN
    RETURN jsonb_build_object(
      'success', true,
      'already_archived', true,
      'candidate_id', v_cand.id,
      'deleted_at', v_cand.deleted_at,
      'deleted_by', v_cand.deleted_by
    );
  END IF;

  -- Soft-delete ONLY: preserve UUID, scores, paid_votes, bonus_votes, penalty_points,
  -- payments, votes, and score_ledger untouched.
  UPDATE public.candidates
  SET
    is_deleted = true,
    deleted_at = v_now,
    deleted_by = v_admin_rec.id,
    status = 'paused',
    updated_at = v_now
  WHERE id = p_candidate_id;

  INSERT INTO public.candidate_admin_audit_log (
    candidate_id,
    action,
    admin_user_id,
    admin_email,
    reason,
    metadata
  ) VALUES (
    p_candidate_id,
    'ARCHIVE_CANDIDATE',
    v_admin_rec.id,
    v_admin_rec.email,
    COALESCE(v_clean_reason, 'Archived by administrator from dashboard'),
    jsonb_build_object(
      'candidate_name', COALESCE(v_cand.display_name, v_cand.name),
      'candidate_type', v_cand.candidate_type,
      'previous_status', v_cand.status,
      'preserved_current_score', v_cand.current_score,
      'preserved_paid_votes', v_cand.paid_votes,
      'preserved_bonus_votes', v_cand.bonus_votes,
      'preserved_penalty_points', v_cand.penalty_points
    )
  );

  RETURN jsonb_build_object(
    'success', true,
    'already_archived', false,
    'candidate_id', p_candidate_id,
    'deleted_at', v_now,
    'deleted_by', v_admin_rec.id
  );
END;
$function$;

ALTER FUNCTION public.archive_candidate(uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.archive_candidate(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.archive_candidate(uuid, text) TO authenticated, service_role;

COMMIT;
