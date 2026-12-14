-- Akun Omza (F4): login codes are keyed by channel and destination. Copy each email code
-- into the new columns before 0014 drops `email`.
-- backfill:start
UPDATE "otp_codes" SET "channel" = 'email', "destination" = "email" WHERE "destination" IS NULL;
-- backfill:end
