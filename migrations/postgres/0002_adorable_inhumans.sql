CREATE TABLE "requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"external_id" text,
	"status" text NOT NULL,
	"auth_source" text NOT NULL,
	"status_url" text NOT NULL,
	"response_url" text NOT NULL,
	"provider_metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"metric_emitted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"last_polled_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_requests_status" ON "requests" USING btree ("status") WHERE "requests"."status" IN ('queued', 'in_progress');--> statement-breakpoint
CREATE INDEX "idx_requests_project" ON "requests" USING btree ("project_id","created_at" DESC);--> statement-breakpoint
CREATE INDEX "idx_requests_external_id" ON "requests" USING btree ("external_id");