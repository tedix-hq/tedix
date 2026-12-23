CREATE FUNCTION guard_work_project_health_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.status NOT IN ('on_track', 'at_risk', 'off_track', 'paused') THEN
		RAISE EXCEPTION 'invalid project health status' USING ERRCODE = '23514';
	END IF;

	IF NOT (CASE NEW.actor_type
		WHEN 'user' THEN EXISTS (
			SELECT FROM organization_members
			WHERE organization_id = NEW.org_id AND user_id = NEW.actor_id AND status = 'active'
		)
		WHEN 'tedi' THEN EXISTS (
			SELECT FROM tedis
			WHERE organization_id = NEW.org_id AND id = NEW.actor_id AND retired_at IS NULL
		)
		WHEN 'external_agent' THEN EXISTS (
			SELECT FROM external_agent_sessions s
			JOIN external_agent_principals p
				ON p.organization_id = s.organization_id AND p.id = s.principal_id
			WHERE s.organization_id = NEW.org_id AND s.principal_id = NEW.actor_id
				AND s.id = NEW.actor_session_id AND s.external_session_key = NEW.actor_external_session_key
				AND s.status = 'active' AND p.status = 'active'
		)
		WHEN 'system' THEN NEW.actor_id = 'tedix'
		ELSE false
	END) THEN
		RAISE EXCEPTION 'invalid health actor' USING ERRCODE = '23514';
	END IF;
	RETURN NEW;
END;
$$;

CREATE TRIGGER work_project_health_insert_guard
BEFORE INSERT ON work_project_health_judgments
FOR EACH ROW EXECUTE FUNCTION guard_work_project_health_insert();

CREATE FUNCTION reject_immutable_core_write() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	RAISE EXCEPTION '%', TG_ARGV[0] USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER work_project_health_immutable
BEFORE UPDATE OR DELETE ON work_project_health_judgments
FOR EACH ROW EXECUTE FUNCTION reject_immutable_core_write('health judgments are immutable');

-- The retention job still deletes expired exposures and labels.
CREATE TRIGGER decision_exposures_no_update
BEFORE UPDATE ON decision_exposures
FOR EACH ROW EXECUTE FUNCTION reject_immutable_core_write('Decision exposures are append-only');

CREATE TRIGGER decision_outcome_labels_no_update
BEFORE UPDATE ON decision_outcome_labels
FOR EACH ROW EXECUTE FUNCTION reject_immutable_core_write('Decision outcome labels are append-only');

CREATE FUNCTION guard_capability_link_scope() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF NOT EXISTS (
		SELECT FROM org_capabilities WHERE id = NEW.capability_id AND organization_id = NEW.organization_id
	) OR NOT (CASE NEW.entity_kind
		WHEN 'skill' THEN EXISTS (
			SELECT FROM skill_entries WHERE id = NEW.entity_id AND organization_id = NEW.organization_id
		)
		WHEN 'app' THEN EXISTS (
			SELECT FROM apps WHERE id = NEW.entity_id AND organization_id = NEW.organization_id
		)
		WHEN 'tedi' THEN EXISTS (
			SELECT FROM tedis WHERE id = NEW.entity_id AND organization_id = NEW.organization_id
		)
		WHEN 'external_agent' THEN EXISTS (
			SELECT FROM external_agent_principals WHERE id = NEW.entity_id AND organization_id = NEW.organization_id
		)
		WHEN 'objective' THEN EXISTS (
			SELECT FROM tedi_objectives WHERE id = NEW.entity_id AND org_id = NEW.organization_id
		)
		ELSE false
	END) THEN
		RAISE EXCEPTION 'capability link endpoints must belong to the same organization' USING ERRCODE = '23514';
	END IF;
	RETURN NEW;
END;
$$;

-- The projection trigger already makes organization_id immutable.
CREATE TRIGGER capability_links_same_org
BEFORE INSERT OR UPDATE OF capability_id, entity_kind, entity_id ON capability_links
FOR EACH ROW EXECUTE FUNCTION guard_capability_link_scope();

CREATE FUNCTION guard_tedi_expertise_scope() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF NOT EXISTS (
		SELECT FROM tedis t
		JOIN memory_domains d ON d.organization_id = t.organization_id
		WHERE t.id = NEW.tedi_id AND d.id = NEW.domain_id
	) THEN
		RAISE EXCEPTION 'tedi expertise endpoints must belong to the same organization' USING ERRCODE = '23514';
	END IF;
	RETURN NEW;
END;
$$;

CREATE TRIGGER tedi_expertise_same_org
BEFORE INSERT OR UPDATE OF tedi_id, domain_id ON tedi_expertise
FOR EACH ROW EXECUTE FUNCTION guard_tedi_expertise_scope();

CREATE FUNCTION guard_work_item_admission_revision() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF TG_OP = 'INSERT' THEN
		IF NEW.admission_spec_revision IS NULL OR NEW.admission_spec_revision IN ('', 'legacy') THEN
			RAISE EXCEPTION 'work item requires fresh admission spec revision' USING ERRCODE = '23514';
		END IF;
	ELSIF ROW(NEW.required_capabilities, NEW.required_authorities, NEW.risk_level, NEW.project_id)
		IS DISTINCT FROM ROW(OLD.required_capabilities, OLD.required_authorities, OLD.risk_level, OLD.project_id)
		AND (
			NEW.admission_spec_revision IS NULL
			OR NEW.admission_spec_revision IN ('', 'legacy', OLD.admission_spec_revision)
			OR NEW.version IS DISTINCT FROM OLD.version + 1
		) THEN
		RAISE EXCEPTION 'admission spec mutation requires fresh revision and version' USING ERRCODE = '23514';
	END IF;
	RETURN NEW;
END;
$$;

CREATE TRIGGER work_items_admission_revision_guard
BEFORE INSERT OR UPDATE OF required_capabilities, required_authorities, risk_level, project_id ON work_items
FOR EACH ROW EXECUTE FUNCTION guard_work_item_admission_revision();
