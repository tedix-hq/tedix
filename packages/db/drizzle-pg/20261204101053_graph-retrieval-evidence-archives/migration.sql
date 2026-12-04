CREATE TABLE "graph_retrieval_evidence_archives" (
	"organization_id" text,
	"policy" text,
	"source_id" text,
	"sha256" text NOT NULL,
	"bytes" bigint NOT NULL,
	CONSTRAINT "graph_retrieval_evidence_archives_pkey" PRIMARY KEY("organization_id","policy","source_id")
);
--> statement-breakpoint
ALTER TABLE "graph_retrieval_evidence_archives" ADD CONSTRAINT "graph_retrieval_evidence_archives_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;