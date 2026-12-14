DROP INDEX "otp_codes_email_idx";--> statement-breakpoint
ALTER TABLE "otp_codes" ALTER COLUMN "channel" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "otp_codes" ALTER COLUMN "destination" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "otp_codes_destination_idx" ON "otp_codes" USING btree ("channel","destination","created_at" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "otp_codes" DROP COLUMN "email";