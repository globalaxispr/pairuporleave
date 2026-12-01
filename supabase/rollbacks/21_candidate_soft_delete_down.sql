-- ============================================================================
-- SAFE ROLLBACK FOR MIGRATION 21: CANDIDATE SOFT DELETE
-- Stored outside supabase/migrations/ so migration runners never execute it
-- as a forward migration.
--
-- Safety guarantees:
--   - Disables the archive_candidate RPC.
--   - Does NOT restore unsafe physical DELETE on public.candidates.
--   - Does NOT expose already-archived candidates publicly (preserves
--     is_deleted = false in public_candidates and public RLS policy).
--   - Preserves is_deleted/deleted_at/deleted_by columns and audit log history.
-- ============================================================================

BEGIN;

DROP FUNCTION IF EXISTS public.archive_candidate(uuid, text);

COMMIT;
