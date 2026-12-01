-- ============================================================================
-- ROLLBACK FOR MIGRATION 21: SAFE CANDIDATE SOFT DELETE
-- Non-destructive rollback: drops archive_candidate RPC and restores prior
-- public_candidates view/policy without dropping historical columns or audit data.
-- ============================================================================

BEGIN;

DROP FUNCTION IF EXISTS public.archive_candidate(uuid, text);

DROP POLICY IF EXISTS "Public can view active candidates" ON public.candidates;
CREATE POLICY "Public can view active candidates"
  ON public.candidates FOR SELECT
  USING (status = 'active');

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
  WHERE status = 'active';

REVOKE ALL ON TABLE public.public_candidates FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.public_candidates TO anon, authenticated, service_role;

COMMIT;
