CREATE INDEX `os_review_batches_org_source_revision_idx` ON `os_review_batches` (`organization_id`,`source_revision_id`);--> statement-breakpoint
CREATE INDEX `os_collaboration_proposals_org_document_idx` ON `os_collaboration_proposals` (`organization_id`,`document_type`,`document_id`);--> statement-breakpoint
CREATE INDEX `idx_work_evidence_uri` ON `work_evidence` (`uri`);