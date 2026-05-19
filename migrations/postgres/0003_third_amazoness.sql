CREATE TYPE "public"."drift_level" AS ENUM('silent', 'moderate', 'significant', 'critical');--> statement-breakpoint
CREATE TABLE "billing_reconciliation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"period_date" date NOT NULL,
	"fal_billed_usd" numeric(14, 4) NOT NULL,
	"gateway_recorded_usd" numeric(14, 4) NOT NULL,
	"drift_percent" numeric(8, 4),
	"drift_level" "drift_level" NOT NULL,
	"orphan_count" integer DEFAULT 0 NOT NULL,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_billing_reconciliation_period_date" UNIQUE("period_date")
);
