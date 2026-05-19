ALTER TABLE "pricing" DROP CONSTRAINT "uq_pricing_provider_model_effective";--> statement-breakpoint
DROP INDEX "idx_pricing_lookup";--> statement-breakpoint
CREATE INDEX "idx_pricing_lookup" ON "pricing" USING btree ("provider","model","source" DESC,"effective_from" DESC);--> statement-breakpoint
ALTER TABLE "pricing" ADD CONSTRAINT "uq_pricing_side_channel" UNIQUE("provider","model","unit","source");