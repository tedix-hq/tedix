CREATE TABLE "runner_throughput" (
	"organization_id" text,
	"machine_name" text,
	"hour" timestamp with time zone,
	"source_id" text,
	"revision" bigint NOT NULL,
	"snapshot" jsonb NOT NULL,
	CONSTRAINT "runner_throughput_pkey" PRIMARY KEY("organization_id","machine_name","hour","source_id")
);
--> statement-breakpoint
ALTER TABLE "runner_throughput" ADD CONSTRAINT "runner_throughput_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;