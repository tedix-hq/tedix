CREATE TABLE "memory_fact_vectors" (
	"fact_id" text PRIMARY KEY,
	"model" text NOT NULL,
	"content_hash" text NOT NULL,
	"vector" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "memory_fact_vectors" ADD CONSTRAINT "memory_fact_vectors_fact_id_memory_facts_id_fk" FOREIGN KEY ("fact_id") REFERENCES "memory_facts"("id") ON DELETE CASCADE;