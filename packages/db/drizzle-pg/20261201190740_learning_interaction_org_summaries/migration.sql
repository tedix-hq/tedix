-- One simple-protocol batch installs the table and both triggers atomically.
SET LOCAL lock_timeout = '2s';
CREATE TABLE "learning_interaction_org_summaries" (
	"organization_id" text PRIMARY KEY,
	"event_count" bigint NOT NULL,
	"quality_count" bigint NOT NULL,
	"governance_count" bigint NOT NULL,
	"lifecycle_count" bigint NOT NULL,
	"personal_count" bigint NOT NULL
);
ALTER TABLE "learning_interaction_org_summaries" ADD CONSTRAINT "learning_interaction_org_summaries_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;
CREATE FUNCTION public.apply_learning_interaction_org_summary_delta(
	event public.learning_interaction_events, delta integer
) RETURNS void LANGUAGE plpgsql AS $function$
BEGIN
	-- Acquire this even when no summary exists, since a rebuild can initialize it.
	PERFORM pg_advisory_xact_lock_shared(hashtextextended('learning-interaction-summary:' || event.organization_id, 0));
	UPDATE public.learning_interaction_org_summaries SET
		event_count = event_count + delta,
		quality_count = quality_count + delta * (event.signal_class = 'quality')::integer,
		governance_count = governance_count + delta * (event.signal_class = 'governance')::integer,
		lifecycle_count = lifecycle_count + delta * (event.signal_class = 'lifecycle')::integer,
		personal_count = personal_count + delta * (event.scope_kind = 'personal')::integer
	WHERE organization_id = event.organization_id;
END;
$function$;
CREATE FUNCTION public.track_learning_interaction_org_summary()
RETURNS trigger LANGUAGE plpgsql AS $function$
BEGIN
	IF TG_OP <> 'INSERT' THEN
		PERFORM public.apply_learning_interaction_org_summary_delta(OLD, -1);
	END IF;
	IF TG_OP <> 'DELETE' THEN
		PERFORM public.apply_learning_interaction_org_summary_delta(NEW, 1);
	END IF;
	RETURN NULL;
END;
$function$;
CREATE TRIGGER learning_interaction_org_summary_insert_or_delete
AFTER INSERT OR DELETE ON public.learning_interaction_events
FOR EACH ROW EXECUTE FUNCTION public.track_learning_interaction_org_summary();
CREATE TRIGGER learning_interaction_org_summary_update
AFTER UPDATE OF organization_id, signal_class, scope_kind ON public.learning_interaction_events
FOR EACH ROW WHEN (
	OLD.organization_id <> NEW.organization_id
	OR OLD.signal_class <> NEW.signal_class
	OR OLD.scope_kind <> NEW.scope_kind
)
EXECUTE FUNCTION public.track_learning_interaction_org_summary();
