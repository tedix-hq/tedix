CREATE TABLE "skill_saved_versions" (
	"skill_id" text,
	"organization_id" text NOT NULL,
	"revision" bigint,
	"content" text NOT NULL,
	"files" jsonb,
	"revision_reasoning" text,
	"saved_at" text,
	CONSTRAINT "skill_saved_versions_pkey" PRIMARY KEY("skill_id","revision")
);
--> statement-breakpoint
ALTER TABLE "skill_saved_versions" ADD CONSTRAINT "skill_saved_versions_skill_id_skill_entries_id_fkey" FOREIGN KEY ("skill_id") REFERENCES "skill_entries"("id") ON DELETE CASCADE;
--> statement-breakpoint
CREATE FUNCTION retain_skill_saved_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	INSERT INTO skill_saved_versions
		(skill_id, organization_id, revision, content, files, revision_reasoning, saved_at)
	VALUES
		(OLD.id, OLD.organization_id, OLD.revision, OLD.content, OLD.files, OLD.revision_reasoning, OLD.updated_at)
	ON CONFLICT (skill_id, revision) DO NOTHING;
	RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER skill_entries_retain_saved_version
	AFTER UPDATE OF revision ON skill_entries
	FOR EACH ROW WHEN (OLD.revision IS DISTINCT FROM NEW.revision)
	EXECUTE FUNCTION retain_skill_saved_version();
