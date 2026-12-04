CREATE TABLE `graph_retrieval_evidence_archives` (
	`organization_id` text NOT NULL,
	`policy` text NOT NULL,
	`source_id` text NOT NULL,
	`sha256` text NOT NULL,
	`bytes` integer NOT NULL,
	CONSTRAINT `graph_retrieval_evidence_archives_pk` PRIMARY KEY(`organization_id`, `policy`, `source_id`),
	CONSTRAINT `fk_graph_retrieval_evidence_archives_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE,
	CONSTRAINT "chk_graph_retrieval_evidence_archive" CHECK("policy" IN ('benchmark', 'graduation') AND length("sha256") = 64 AND "bytes" > 0)
);
