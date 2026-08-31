ALTER TABLE "requests" ADD COLUMN "provider_charge_micro_usd" bigint;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "provider_billing_state" text;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "billing_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "billing_next_attempt_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "idx_requests_billing_next_attempt" ON "requests" USING btree ("billing_next_attempt_at") WHERE "requests"."billing_next_attempt_at" IS NOT NULL;