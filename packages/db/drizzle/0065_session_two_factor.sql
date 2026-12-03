-- Klang 0.0.22: when a session passed the two-factor code (docs/09, 2FA). The admin panel
-- only lets in a session that has it; every existing one starts without it, so the staff
-- sign in again once, with their code. Numbered 0065: 0063 and 0064 belong to the cleanup and
-- the gateway review.
-- Every request reads `sessions`: the lock wait is bounded, like 0061 and 0062.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "two_factor_verified_at" timestamp with time zone;
