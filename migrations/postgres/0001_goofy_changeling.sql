CREATE TABLE "pricing" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"unit" text NOT NULL,
	"unit_price_usd" numeric(12, 8) NOT NULL,
	"source" text DEFAULT 'auto' NOT NULL,
	"effective_from" timestamp with time zone DEFAULT now() NOT NULL,
	"notes" text,
	CONSTRAINT "uq_pricing_provider_model_effective" UNIQUE("provider","model","effective_from")
);
--> statement-breakpoint
CREATE INDEX "idx_pricing_lookup" ON "pricing" USING btree ("provider","model","effective_from" DESC);