CREATE TABLE "os_connection_deliveries" (
	"id" text PRIMARY KEY,
	"subscription_id" text NOT NULL,
	"provider_event_id" text NOT NULL,
	"payload" text NOT NULL,
	"attempts" bigint DEFAULT 0 NOT NULL,
	"next_attempt_at" text
);
--> statement-breakpoint
CREATE TABLE "os_connection_subscriptions" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"gadget_id" text NOT NULL,
	"connection_instance_id" text NOT NULL,
	"connection_resource_id" text NOT NULL,
	"event_type" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"poll_skill_id" text,
	"poll_cursor_at" text NOT NULL,
	"poll_checked_at" text DEFAULT '' NOT NULL,
	"poll_cursor_id" text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "os_connection_deliveries_event_idx" ON "os_connection_deliveries" ("subscription_id","provider_event_id");--> statement-breakpoint
CREATE INDEX "os_connection_deliveries_next_idx" ON "os_connection_deliveries" ("next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "os_connection_subscriptions_filter_idx" ON "os_connection_subscriptions" ("organization_id","connection_resource_id","gadget_id","event_type");--> statement-breakpoint
CREATE INDEX "os_connection_subscriptions_poll_idx" ON "os_connection_subscriptions" ("enabled","poll_skill_id");--> statement-breakpoint
ALTER TABLE "os_connection_deliveries" ADD CONSTRAINT "os_connection_deliveries_subscription_id_os_connection_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "os_connection_subscriptions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "os_connection_subscriptions" ADD CONSTRAINT "os_connection_subscriptions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "os_connection_subscriptions" ADD CONSTRAINT "os_connection_subscriptions_gadget_id_os_gadgets_id_fk" FOREIGN KEY ("gadget_id") REFERENCES "os_gadgets"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "os_connection_subscriptions" ADD CONSTRAINT "os_connection_subscriptions_connection_resource_id_os_workspace_resources_id_fk" FOREIGN KEY ("connection_resource_id") REFERENCES "os_workspace_resources"("id") ON DELETE CASCADE;