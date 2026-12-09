-- Port the remaining D1 guards on lane 4 billing tables to Postgres:
-- provider cost evidence is append-only, a superseding version must name an
-- existing parent for the same call that has no other child, and attributed
-- call costs need an organization. Also adds the two partial unique indexes
-- D1 enforces on cost evidence (one root per call, one child per parent),
-- which the generated Postgres schema leaves out. Messages match D1.

DO $install$

BEGIN

LOCK TABLE billing_provider_cost_evidence_versions, tedi_call_costs IN SHARE ROW EXCLUSIVE MODE;

CREATE UNIQUE INDEX uniq_provider_cost_evidence_original_root
	ON billing_provider_cost_evidence_versions (original_org_id, source_gateway_id, gateway_log_id, source_call_id)
	WHERE supersedes_evidence_version_id IS NULL;

CREATE UNIQUE INDEX uniq_provider_cost_evidence_child
	ON billing_provider_cost_evidence_versions (supersedes_evidence_version_id)
	WHERE supersedes_evidence_version_id IS NOT NULL;

CREATE FUNCTION provider_cost_evidence_immutable_fn() RETURNS trigger
LANGUAGE plpgsql AS $function$
BEGIN
	RAISE EXCEPTION 'immutable cost evidence' USING ERRCODE = '23514';
END;
$function$;

CREATE TRIGGER provider_cost_evidence_no_delete
BEFORE DELETE ON billing_provider_cost_evidence_versions
FOR EACH ROW EXECUTE FUNCTION provider_cost_evidence_immutable_fn();

CREATE TRIGGER provider_cost_evidence_no_update
BEFORE UPDATE ON billing_provider_cost_evidence_versions
FOR EACH ROW EXECUTE FUNCTION provider_cost_evidence_immutable_fn();

CREATE FUNCTION provider_cost_evidence_parent_guard_fn() RETURNS trigger
LANGUAGE plpgsql AS $function$
BEGIN
	-- uniq_provider_cost_evidence_child settles concurrent siblings.
	IF NEW.supersedes_evidence_version_id = NEW.id
		OR NOT EXISTS (
			SELECT 1 FROM billing_provider_cost_evidence_versions p
			WHERE p.id = NEW.supersedes_evidence_version_id
				AND p.original_org_id = NEW.original_org_id
				AND p.source_gateway_id = NEW.source_gateway_id
				AND p.gateway_log_id = NEW.gateway_log_id
				AND p.source_call_id = NEW.source_call_id
				AND p.scope_digest = NEW.scope_digest)
		OR EXISTS (
			SELECT 1 FROM billing_provider_cost_evidence_versions c
			WHERE c.supersedes_evidence_version_id = NEW.supersedes_evidence_version_id)
	THEN
		RAISE EXCEPTION 'invalid evidence parent' USING ERRCODE = '23514';
	END IF;
	RETURN NEW;
END;
$function$;

CREATE TRIGGER provider_cost_evidence_parent_guard
BEFORE INSERT ON billing_provider_cost_evidence_versions
FOR EACH ROW WHEN (NEW.supersedes_evidence_version_id IS NOT NULL)
EXECUTE FUNCTION provider_cost_evidence_parent_guard_fn();

CREATE FUNCTION require_org_id_for_attributed_calls_fn() RETURNS trigger
LANGUAGE plpgsql AS $function$
BEGIN
	RAISE EXCEPTION 'tedi_call_costs: org_id is required when session_type is tedi/tedi_observer/kernel' USING ERRCODE = '23502';
END;
$function$;

CREATE TRIGGER require_org_id_for_attributed_calls
BEFORE INSERT ON tedi_call_costs
FOR EACH ROW WHEN (NEW.session_type IN ('tedi', 'tedi_observer', 'kernel') AND NEW.org_id IS NULL)
EXECUTE FUNCTION require_org_id_for_attributed_calls_fn();

END

$install$;
