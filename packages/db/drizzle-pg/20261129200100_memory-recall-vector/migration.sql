ALTER TABLE "public"."memory_facts" ADD COLUMN "recall_vector" tsvector;
--> statement-breakpoint
CREATE FUNCTION "public"."set_memory_fact_recall_vector"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $function$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF OLD.recall_vector IS NOT NULL
            AND NEW.recall_vector IS NOT DISTINCT FROM OLD.recall_vector
            AND NEW.summary IS NOT DISTINCT FROM OLD.summary
            AND NEW.content IS NOT DISTINCT FROM OLD.content THEN
            RETURN NEW;
        END IF;
    END IF;
    NEW.recall_vector := to_tsvector('simple', coalesce(NEW.summary, '') || E'\n' || NEW.content);
    RETURN NEW;
END;
$function$;
--> statement-breakpoint
CREATE TRIGGER "memory_facts_set_recall_vector" BEFORE INSERT OR UPDATE
ON "public"."memory_facts" FOR EACH ROW EXECUTE FUNCTION "public"."set_memory_fact_recall_vector"();
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_memory_facts_recall_vector_gin" ON "public"."memory_facts" USING gin ("recall_vector");
