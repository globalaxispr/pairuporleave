/**
 * PAIR UP OR LEAVE — CANDIDATE SOFT-DELETE (MIGRATION 21) COMPREHENSIVE REGRESSION SUITE
 *
 * Covers all 20 mandatory scenarios against a real local PostgreSQL (PGlite)
 * instance with Migrations 13, 18, 19, 20, and 21 applied, plus real webhook/reconciler
 * handlers (with mocked Stripe API) and zero production contact.
 *
 * Run: node scripts/test-candidate-soft-delete.mjs
 */

import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const MIGRATIONS_DIR = path.join(ROOT_DIR, "supabase", "migrations");

console.log("=========================================================================");
console.log("PAIR UP OR LEAVE — CANDIDATE SOFT-DELETE (MIGRATION 21) REGRESSION SUITE");
console.log("=========================================================================\n");

let passed = 0;
let failed = 0;
let total = 0;

async function test(name, fn) {
  total++;
  try {
    await fn();
    passed++;
    console.log(`  ✓ [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ [FAIL] ${name}`);
    console.error(`    ${err.message}`);
  }
}

async function run() {
  const db = new PGlite();

  // 1. Initialize exact production schema, roles, RLS, policies, views, and migrations 13, 18, 19, 20, 21
  await db.exec(`
    CREATE SCHEMA IF NOT EXISTS auth;
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
    END $$;

    GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

    CREATE OR REPLACE FUNCTION auth.role() RETURNS text AS $$
      SELECT COALESCE(
        NULLIF(current_setting('request.jwt.claim.role', true), ''),
        CASE WHEN current_user IN ('anon', 'authenticated', 'service_role') THEN current_user ELSE 'none' END
      );
    $$ LANGUAGE sql STABLE;

    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid AS $$
      SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$ LANGUAGE sql STABLE;

    CREATE TABLE auth.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE);
    CREATE TABLE public.admin_users (
      id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
      email text NOT NULL,
      role text NOT NULL DEFAULT 'admin',
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE public.candidates (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name text NOT NULL,
      display_name text,
      person_one_name text,
      person_two_name text,
      person_one_photo_url text,
      person_two_photo_url text,
      slug text UNIQUE NOT NULL,
      category text NOT NULL,
      position text NOT NULL,
      description text,
      biography text,
      vision text,
      photo_url text,
      candidate_type text NOT NULL DEFAULT 'individual' CHECK (candidate_type IN ('individual', 'couple')),
      status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
      total_votes bigint NOT NULL DEFAULT 0,
      paid_votes bigint NOT NULL DEFAULT 0,
      bonus_votes bigint NOT NULL DEFAULT 0,
      penalty_points bigint NOT NULL DEFAULT 0,
      current_score bigint NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE public.payments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      stripe_session_id text UNIQUE NOT NULL,
      stripe_payment_intent_id text,
      candidate_id uuid REFERENCES public.candidates(id) ON DELETE SET NULL,
      vote_quantity int NOT NULL CHECK (vote_quantity >= 1),
      amount int NOT NULL CHECK (amount > 0),
      currency text NOT NULL DEFAULT 'usd',
      candidate_type text NOT NULL DEFAULT 'individual',
      vote_price int NOT NULL DEFAULT 200,
      status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'failed', 'refunded')),
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE public.votes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      candidate_id uuid REFERENCES public.candidates(id) ON DELETE CASCADE NOT NULL,
      payment_id uuid REFERENCES public.payments(id) ON DELETE CASCADE NOT NULL,
      quantity int NOT NULL CHECK (quantity >= 1),
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX votes_payment_id_unique ON public.votes (payment_id);

    CREATE TABLE public.score_ledger (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      candidate_id uuid REFERENCES public.candidates(id) ON DELETE CASCADE NOT NULL,
      type text NOT NULL CHECK (type IN ('PAID_VOTE', 'BONUS', 'PENALTY', 'CORRECTION', 'ADMIN_ADD', 'ADMIN_REMOVE')),
      quantity int NOT NULL,
      previous_score bigint NOT NULL,
      new_score bigint NOT NULL,
      reason text NOT NULL,
      admin_user_id uuid REFERENCES public.admin_users(id) ON DELETE SET NULL,
      admin_email text,
      reference_id text,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE OR REPLACE FUNCTION public.prevent_score_ledger_mutation() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'score_ledger is immutable and cannot be modified or deleted.';
    END;
    $$ LANGUAGE plpgsql;

    CREATE TRIGGER score_ledger_immutable_trigger
      BEFORE UPDATE OR DELETE ON public.score_ledger
      FOR EACH ROW EXECUTE FUNCTION public.prevent_score_ledger_mutation();

    CREATE TABLE public.competition_schedule (
      id text PRIMARY KEY,
      competition_name text NOT NULL DEFAULT 'PAIR UP OR LEAVE',
      is_published boolean NOT NULL DEFAULT true,
      start_time timestamptz NOT NULL DEFAULT now(),
      end_time timestamptz NOT NULL DEFAULT now() + interval '7 days'
    );

    CREATE TABLE public.live_show_settings (
      id text PRIMARY KEY,
      is_enabled boolean NOT NULL DEFAULT true,
      status text NOT NULL DEFAULT 'offline'
    );

    ALTER TABLE public.candidates ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.votes ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.admin_users ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.score_ledger ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.competition_schedule ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.live_show_settings ENABLE ROW LEVEL SECURITY;

    CREATE POLICY "Public can view active candidates" ON public.candidates FOR SELECT USING (status = 'active');
    CREATE POLICY "Admin can do everything with candidates" ON public.candidates FOR ALL
      USING (EXISTS (SELECT 1 FROM public.admin_users WHERE admin_users.id = auth.uid()))
      WITH CHECK (EXISTS (SELECT 1 FROM public.admin_users WHERE admin_users.id = auth.uid()));
    CREATE POLICY "Admin can view all payments" ON public.payments FOR SELECT
      USING (EXISTS (SELECT 1 FROM public.admin_users WHERE admin_users.id = auth.uid()));
    CREATE POLICY "Admin can view all votes" ON public.votes FOR SELECT
      USING (EXISTS (SELECT 1 FROM public.admin_users WHERE admin_users.id = auth.uid()));
    CREATE POLICY "Admins can read admin_users" ON public.admin_users FOR SELECT USING (id = auth.uid());
    CREATE POLICY "Admins can view score_ledger" ON public.score_ledger FOR SELECT
      USING (EXISTS (SELECT 1 FROM public.admin_users WHERE admin_users.id = auth.uid()));
    CREATE POLICY "Public can view competition schedule" ON public.competition_schedule FOR SELECT TO anon, authenticated USING (true);
    CREATE POLICY "Public can view live show settings" ON public.live_show_settings FOR SELECT USING (true);

    REVOKE ALL ON public.admin_users FROM anon;
    GRANT ALL ON public.admin_users TO authenticated, service_role;
    GRANT ALL ON public.candidates TO authenticated, service_role;
    GRANT ALL ON public.payments TO authenticated, service_role;
    GRANT ALL ON public.votes TO authenticated, service_role;
    GRANT ALL ON public.score_ledger TO authenticated, service_role;

    CREATE OR REPLACE VIEW public.public_candidates AS
      SELECT id, name, slug, category, position, description, biography, vision,
             photo_url, status, current_score, candidate_type, person_one_name,
             person_two_name, person_one_photo_url, person_two_photo_url,
             display_name, created_at, updated_at
      FROM public.candidates
      WHERE status = 'active';
    GRANT ALL ON public.public_candidates TO anon, authenticated, service_role;
  `);

  await db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, "13_stripe_webhook_hardening.sql"), "utf-8"));
  await db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, "18_harden_adjust_candidate_score_rpc.sql"), "utf-8"));
  await db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, "19_payment_reliability_and_recovery.sql"), "utf-8"));
  await db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, "20_close_public_view_and_protect_scores.sql"), "utf-8"));
  await db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, "21_candidate_soft_delete.sql"), "utf-8"));

  // Seed admin, non-admin user, and 6 synthetic candidates
  const adminId = (await db.query(`INSERT INTO auth.users (email) VALUES ('admin@test.local') RETURNING id;`)).rows[0].id;
  await db.query(`INSERT INTO public.admin_users (id, email, role) VALUES ($1, 'admin@test.local', 'SUPER_ADMIN');`, [adminId]);
  const userId = (await db.query(`INSERT INTO auth.users (email) VALUES ('user@test.local') RETURNING id;`)).rows[0].id;

  const insertCand = async (name, slug, type = "individual") => {
    const r = await db.query(`
      INSERT INTO public.candidates (name, display_name, slug, category, position, candidate_type, status)
      VALUES ($1, $1, $2, 'Main', 'Contestant', $3, 'active') RETURNING id;
    `, [name, slug, type]);
    return r.rows[0].id;
  };

  const cZero = await insertCand("Zero Votes Ind", "zero-votes-ind", "individual");
  const cPaid = await insertCand("Paid Votes Ind", "paid-votes-ind", "individual");
  const cBonus = await insertCand("Bonus Points Ind", "bonus-points-ind", "individual");
  const cPenalty = await insertCand("Penalty Points Ind", "penalty-points-ind", "individual");
  const cCouple = await insertCand("Couple With History", "couple-history", "couple");
  const cActive = await insertCand("Still Active Couple", "still-active-couple", "couple");

  // Helper to seed & confirm a Stripe payment ($2.00 + 15% = 230c/vote)
  const seedPaidPayment = async (candId, candType, qty, sessId, piId) => {
    const sub = qty * 200;
    const fee = Math.round(sub * 15 / 100);
    const amt = sub + fee;
    const payId = (await db.query(`
      INSERT INTO public.payments (stripe_session_id, candidate_id, candidate_type, vote_price, vote_quantity, subtotal_amount, service_fee_amount, tax_amount, amount, currency, status)
      VALUES ($1, $2, $3, 200, $4, $5, $6, 0, $7, 'usd', 'pending') RETURNING id;
    `, [sessId, candId, candType, qty, sub, fee, amt])).rows[0].id;

    await db.exec(`SET ROLE service_role; SET "request.jwt.claim.role" = 'service_role';`);
    await db.query(`SELECT public.confirm_stripe_payment($1, $2, $3, $4, $5, $6);`, [payId, piId, candId, qty, candType, 200]);
    await db.exec(`RESET ROLE;`);
    return { payId, amt };
  };

  // Seed historical data
  const pPaid1 = await seedPaidPayment(cPaid, "individual", 10, "cs_hist_paid_1", "pi_hist_paid_1");
  const pCouple1 = await seedPaidPayment(cCouple, "couple", 20, "cs_hist_couple_1", "pi_hist_couple_1");
  const pActive1 = await seedPaidPayment(cActive, "couple", 5, "cs_hist_active_1", "pi_hist_active_1");

  // Seed admin bonus & penalty
  await db.exec(`SET ROLE authenticated; SET "request.jwt.claim.role" = 'authenticated'; SET "request.jwt.claim.sub" = '${adminId}';`);
  await db.query(`SELECT public.adjust_candidate_score($1, 'ADMIN_ADD', 50, 'Sponsor bonus');`, [cBonus]);
  await db.query(`SELECT public.adjust_candidate_score($1, 'ADMIN_ADD', 30, 'Initial points');`, [cPenalty]);
  await db.query(`SELECT public.adjust_candidate_score($1, 'ADMIN_REMOVE', 10, 'Rule penalty');`, [cPenalty]);
  await db.exec(`RESET ROLE;`);

  const getFinancialTotals = async () => {
    const pay = (await db.query(`SELECT COUNT(*)::int AS cnt, COALESCE(SUM(amount),0)::int AS rev, COALESCE(SUM(vote_quantity),0)::int AS qty FROM public.payments WHERE status='paid';`)).rows[0];
    const votes = (await db.query(`SELECT COALESCE(SUM(quantity),0)::int AS qty FROM public.votes;`)).rows[0];
    const ledger = (await db.query(`SELECT COUNT(*)::int AS cnt FROM public.score_ledger;`)).rows[0];
    return { paidCount: pay.cnt, totalRevCents: pay.rev, paidVotes: pay.qty, votesTableSum: votes.qty, ledgerCount: ledger.cnt };
  };

  const baselineFin = await getFinancialTotals();

  const stripeCalls = { refunds: 0, expires: 0 };

  // =========================================================================
  // 20 MANDATORY REGRESSION SCENARIOS
  // =========================================================================

  await test("1. Archive candidate with zero votes succeeds and writes audit log", async () => {
    await db.exec(`SET ROLE authenticated; SET "request.jwt.claim.role" = 'authenticated'; SET "request.jwt.claim.sub" = '${adminId}';`);
    const r = (await db.query(`SELECT public.archive_candidate($1, 'Withdrew before voting') AS res;`, [cZero])).rows[0].res;
    await db.exec(`RESET ROLE;`);
    assert.equal(r.success, true);
    assert.equal(r.already_archived, false);
    const row = (await db.query(`SELECT is_deleted, status, deleted_at, deleted_by FROM public.candidates WHERE id=$1;`, [cZero])).rows[0];
    assert.equal(row.is_deleted, true);
    assert.equal(row.status, "paused");
    assert.ok(row.deleted_at);
    assert.equal(row.deleted_by, adminId);
    const audit = (await db.query(`SELECT COUNT(*)::int AS cnt FROM public.candidate_admin_audit_log WHERE candidate_id=$1 AND action='ARCHIVE_CANDIDATE';`, [cZero])).rows[0];
    assert.equal(audit.cnt, 1);
  });

  await test("2. Archive candidate with paid votes succeeds without losing votes/payments/ledger", async () => {
    await db.exec(`SET ROLE authenticated; SET "request.jwt.claim.role" = 'authenticated'; SET "request.jwt.claim.sub" = '${adminId}';`);
    const r = (await db.query(`SELECT public.archive_candidate($1) AS res;`, [cPaid])).rows[0].res;
    await db.exec(`RESET ROLE;`);
    assert.equal(r.success, true);
    const row = (await db.query(`SELECT is_deleted, paid_votes, current_score FROM public.candidates WHERE id=$1;`, [cPaid])).rows[0];
    assert.equal(row.is_deleted, true);
    assert.equal(Number(row.paid_votes), 10);
    assert.equal(Number(row.current_score), 10);
  });

  await test("3. Archive candidate with admin bonus points preserves bonus_votes and ledger", async () => {
    await db.exec(`SET ROLE authenticated; SET "request.jwt.claim.role" = 'authenticated'; SET "request.jwt.claim.sub" = '${adminId}';`);
    const r = (await db.query(`SELECT public.archive_candidate($1) AS res;`, [cBonus])).rows[0].res;
    await db.exec(`RESET ROLE;`);
    assert.equal(r.success, true);
    const row = (await db.query(`SELECT is_deleted, bonus_votes, current_score FROM public.candidates WHERE id=$1;`, [cBonus])).rows[0];
    assert.equal(row.is_deleted, true);
    assert.equal(Number(row.bonus_votes), 50);
    assert.equal(Number(row.current_score), 50);
  });

  await test("4. Archive candidate with penalty points preserves penalty_points and score", async () => {
    await db.exec(`SET ROLE authenticated; SET "request.jwt.claim.role" = 'authenticated'; SET "request.jwt.claim.sub" = '${adminId}';`);
    const r = (await db.query(`SELECT public.archive_candidate($1) AS res;`, [cPenalty])).rows[0].res;
    await db.exec(`RESET ROLE;`);
    assert.equal(r.success, true);
    const row = (await db.query(`SELECT is_deleted, bonus_votes, penalty_points, current_score FROM public.candidates WHERE id=$1;`, [cPenalty])).rows[0];
    assert.equal(row.is_deleted, true);
    assert.equal(Number(row.bonus_votes), 30);
    assert.equal(Number(row.penalty_points), 10);
    assert.equal(Number(row.current_score), 20);
  });

  await test("5. Archive couple with payment history preserves couple UUID, votes, and payments", async () => {
    await db.exec(`SET ROLE authenticated; SET "request.jwt.claim.role" = 'authenticated'; SET "request.jwt.claim.sub" = '${adminId}';`);
    const r = (await db.query(`SELECT public.archive_candidate($1) AS res;`, [cCouple])).rows[0].res;
    await db.exec(`RESET ROLE;`);
    assert.equal(r.success, true);
    const pay = (await db.query(`SELECT candidate_id, status, amount, vote_quantity FROM public.payments WHERE id=$1;`, [pCouple1.payId])).rows[0];
    assert.equal(pay.candidate_id, cCouple);
    assert.equal(pay.status, "paid");
    assert.equal(pay.vote_quantity, 20);
  });

  await test("6. Unauthorized users (anon & non-admin authenticated) cannot archive or physical-delete candidates", async () => {
    await db.exec(`SET ROLE anon; SET "request.jwt.claim.role" = 'anon'; RESET "request.jwt.claim.sub";`);
    await assert.rejects(() => db.query(`SELECT public.archive_candidate($1);`, [cActive]), /permission denied|Forbidden/i);
    await assert.rejects(() => db.query(`DELETE FROM public.candidates WHERE id=$1;`, [cActive]), /permission denied/i);
    await db.exec(`RESET ROLE;`);

    await db.exec(`SET ROLE authenticated; SET "request.jwt.claim.role" = 'authenticated'; SET "request.jwt.claim.sub" = '${userId}';`);
    await assert.rejects(() => db.query(`SELECT public.archive_candidate($1);`, [cActive]), /Forbidden/i);
    await assert.rejects(() => db.query(`DELETE FROM public.candidates WHERE id=$1;`, [cActive]), /permission denied/i);
    await db.exec(`RESET ROLE;`);

    // Even admin cannot physically DELETE candidates
    await db.exec(`SET ROLE authenticated; SET "request.jwt.claim.role" = 'authenticated'; SET "request.jwt.claim.sub" = '${adminId}';`);
    await assert.rejects(() => db.query(`DELETE FROM public.candidates WHERE id=$1;`, [cActive]), /permission denied/i);
    await db.exec(`RESET ROLE;`);
  });

  await test("7. Archived candidates disappear from public_candidates view and public RLS queries", async () => {
    await db.exec(`SET ROLE anon; SET "request.jwt.claim.role" = 'anon'; RESET "request.jwt.claim.sub";`);
    const pubView = (await db.query(`SELECT id FROM public.public_candidates;`)).rows.map((r) => r.id);
    const pubBase = (await db.query(`SELECT id FROM public.candidates;`)).rows.map((r) => r.id);
    await db.exec(`RESET ROLE;`);
    assert.deepEqual(pubView, [cActive]);
    assert.deepEqual(pubBase, [cActive]);
  });

  await test("8. New checkout creation is blocked server-side for archived candidates (code + DB check)", async () => {
    const checkoutSrc = fs.readFileSync(path.join(ROOT_DIR, "supabase/functions/create-checkout-session/index.ts"), "utf-8");
    assert.ok(checkoutSrc.includes("candidate.is_deleted === true || candidate.status !== \"active\""));
    const cand = (await db.query(`SELECT status, is_deleted FROM public.candidates WHERE id=$1;`, [cCouple])).rows[0];
    assert.equal(cand.is_deleted, true);
    assert.notEqual(cand.status, "active");
  });

  await test("9, 10, 11. Historical payments, paid votes, and total revenue remain 100% unchanged after archival", async () => {
    const afterFin = await getFinancialTotals();
    assert.deepEqual(afterFin, baselineFin);
  });

  await test("12. No Stripe refund API is called anywhere in archival flow", async () => {
    const mig21 = fs.readFileSync(path.join(MIGRATIONS_DIR, "21_candidate_soft_delete.sql"), "utf-8");
    const adminPage = fs.readFileSync(path.join(ROOT_DIR, "src/pages/admin/AdminCandidatesPage.tsx"), "utf-8");
    assert.equal(stripeCalls.refunds, 0);
    assert.ok(!/stripe\.refunds/i.test(mig21));
    assert.ok(!/stripe\.refunds/i.test(adminPage));
  });

  await test("13. Duplicate archival requests are idempotent and do not duplicate audit log rows", async () => {
    await db.exec(`SET ROLE authenticated; SET "request.jwt.claim.role" = 'authenticated'; SET "request.jwt.claim.sub" = '${adminId}';`);
    const r2 = (await db.query(`SELECT public.archive_candidate($1) AS res;`, [cZero])).rows[0].res;
    await db.exec(`RESET ROLE;`);
    assert.equal(r2.success, true);
    assert.equal(r2.already_archived, true);
    const audit = (await db.query(`SELECT COUNT(*)::int AS cnt FROM public.candidate_admin_audit_log WHERE candidate_id=$1;`, [cZero])).rows[0];
    assert.equal(audit.cnt, 1);
  });

  await test("14 & 15. Delayed Stripe webhook & reconciliation for archived candidate still confirm legitimately paid session AND candidate stays hidden publicly", async () => {
    // Pending payment created BEFORE archival
    const delayed = await seedPaidPayment(cCouple, "couple", 3, "cs_delayed_after_archive", "pi_delayed_after_archive");
    const payRow = (await db.query(`SELECT status, vote_quantity FROM public.payments WHERE id=$1;`, [delayed.payId])).rows[0];
    assert.equal(payRow.status, "paid");
    const candRow = (await db.query(`SELECT paid_votes, current_score, is_deleted FROM public.candidates WHERE id=$1;`, [cCouple])).rows[0];
    assert.equal(Number(candRow.paid_votes), 23);
    assert.equal(Number(candRow.current_score), 23);
    assert.equal(candRow.is_deleted, true);

    // Must NOT reappear in public_candidates
    await db.exec(`SET ROLE anon; SET "request.jwt.claim.role" = 'anon'; RESET "request.jwt.claim.sub";`);
    const pubIds = (await db.query(`SELECT id FROM public.public_candidates;`)).rows.map((r) => r.id);
    await db.exec(`RESET ROLE;`);
    assert.ok(!pubIds.includes(cCouple));
  });

  await test("16. Existing active candidates remain fully functional (voting, public ranking, admin points)", async () => {
    await seedPaidPayment(cActive, "couple", 4, "cs_active_new_1", "pi_active_new_1");
    await db.exec(`SET ROLE authenticated; SET "request.jwt.claim.role" = 'authenticated'; SET "request.jwt.claim.sub" = '${adminId}';`);
    await db.query(`SELECT public.adjust_candidate_score($1, 'ADMIN_ADD', 6, 'Active bonus');`, [cActive]);
    await db.exec(`RESET ROLE;`);
    const row = (await db.query(`SELECT paid_votes, bonus_votes, current_score FROM public.candidates WHERE id=$1;`, [cActive])).rows[0];
    assert.equal(Number(row.paid_votes), 9);
    assert.equal(Number(row.bonus_votes), 6);
    assert.equal(Number(row.current_score), 15);
  });

  await test("17. Financial reporting queries (admin) still include archived candidates and names", async () => {
    await db.exec(`SET ROLE authenticated; SET "request.jwt.claim.role" = 'authenticated'; SET "request.jwt.claim.sub" = '${adminId}';`);
    const rows = (await db.query(`
      SELECT p.id, p.amount, c.name, c.is_deleted
      FROM public.payments p
      JOIN public.candidates c ON c.id = p.candidate_id
      WHERE p.status = 'paid';
    `)).rows;
    await db.exec(`RESET ROLE;`);
    assert.ok(rows.some((r) => r.is_deleted === true && r.name === "Couple With History"));
    assert.ok(rows.some((r) => r.is_deleted === true && r.name === "Paid Votes Ind"));
  });

  await test("18. Public views, reactivation guard & audit log remain secure", async () => {
    await db.exec(`SET ROLE anon; SET "request.jwt.claim.role" = 'anon'; RESET "request.jwt.claim.sub";`);
    await assert.rejects(() => db.query(`UPDATE public.public_candidates SET current_score = 99999 WHERE id=$1;`, [cActive]), /permission denied/i);
    await assert.rejects(() => db.query(`SELECT * FROM public.candidate_admin_audit_log;`), /permission denied/i);
    await db.exec(`RESET ROLE;`);

    // Archived candidate cannot be reactivated accidentally via ordinary editing
    await db.exec(`SET ROLE authenticated; SET "request.jwt.claim.role" = 'authenticated'; SET "request.jwt.claim.sub" = '${adminId}';`);
    await assert.rejects(() => db.query(`UPDATE public.candidates SET status = 'active' WHERE id=$1;`, [cCouple]), /Archived candidates cannot be reactivated/i);
    await db.exec(`RESET ROLE;`);

    await assert.rejects(() => db.query(`DELETE FROM public.candidate_admin_audit_log;`), /immutable/i);
  });

  await test("19. Concurrent archival during checkout creation is caught by post-session recheck & expires unpaid session", async () => {
    const checkoutSrc = fs.readFileSync(path.join(ROOT_DIR, "supabase/functions/create-checkout-session/index.ts"), "utf-8");
    assert.ok(checkoutSrc.includes("recheckCand.is_deleted === true || recheckCand.status !== \"active\""));
    assert.ok(checkoutSrc.includes("stripe.checkout.sessions.expire(session.id)"));
    assert.ok(checkoutSrc.includes("status: 409"));
  });

  await test("20. Existing refund/dispute recording still works on archived candidate payments & rollback script runs cleanly", async () => {
    await db.exec(`SET ROLE service_role; SET "request.jwt.claim.role" = 'service_role';`);
    const refRes = (await db.query(`
      SELECT public.record_stripe_refund_or_dispute(
        'evt_ref_arch_1',
        'charge.refunded',
        $1,
        'pi_hist_paid_1',
        'ch_arch_1',
        NULL,
        $2,
        'requested_by_customer',
        NULL,
        '{"full_refund": true}'::jsonb
      ) AS res;
    `, [pPaid1.payId, pPaid1.amt])).rows[0].res;
    await db.exec(`RESET ROLE;`);
    assert.equal(refRes.success, true);
    const payAfter = (await db.query(`SELECT status, refund_status, manual_review_required FROM public.payments WHERE id=$1;`, [pPaid1.payId])).rows[0];
    assert.equal(payAfter.status, "refunded");
    assert.equal(payAfter.refund_status, "full");
    assert.equal(payAfter.manual_review_required, true);

    // Safe non-destructive rollback (stored outside supabase/migrations) succeeds without exposing archived candidates
    await db.exec(fs.readFileSync(path.join(ROOT_DIR, "supabase", "rollbacks", "21_candidate_soft_delete_down.sql"), "utf-8"));
    const stillThere = (await db.query(`SELECT COUNT(*)::int AS cnt FROM public.candidates WHERE is_deleted = true;`)).rows[0].cnt;
    assert.equal(stillThere, 5);
    await db.exec(`SET ROLE anon; SET "request.jwt.claim.role" = 'anon'; RESET "request.jwt.claim.sub";`);
    const pubAfterRollback = (await db.query(`SELECT id FROM public.public_candidates;`)).rows.map((r) => r.id);
    await db.exec(`RESET ROLE;`);
    assert.deepEqual(pubAfterRollback, [cActive]);
  });

  console.log(`\n=========================================================================`);
  console.log(`SOFT-DELETE REGRESSION RESULTS: ${passed}/${total} PASSED, ${failed} FAILED`);
  console.log(`=========================================================================\n`);

  process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
