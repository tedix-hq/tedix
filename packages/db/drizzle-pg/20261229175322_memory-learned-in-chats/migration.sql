-- What an organization tedi learned in a chat moves to that chat, so it is read
-- back only for people who can open it. Nothing is deleted. A memory whose chat
-- is not known keeps its run as origin, which no reader matches.
WITH chat_decisions AS (
	SELECT d.org_id, d.tedi_id, d.run_id, d.created_at, d.evidence ->> 'sourceSessionId' AS session_key
	FROM tedi_rationale_records d
	WHERE d.evidence ->> 'sourceSessionId' LIKE 'workspace:%'
		OR d.evidence ->> 'sourceSessionId' LIKE 'agent:main:chat-%'
), chat_facts AS (
	SELECT f.id, (
		SELECT c.session_key FROM chat_decisions c
		WHERE c.org_id = f.organization_id AND c.tedi_id = f.tedi_id
			AND (
				c.run_id = f.source_session_id
				-- A Home chat's memory names its request, not its run. Its decision
				-- is written in the same pass.
				OR (
					c.session_key LIKE 'agent:main:chat-%'
					AND f.source_session_id NOT LIKE '%:guest:%'
					AND CASE WHEN pg_input_is_valid(c.created_at, 'timestamptz') AND pg_input_is_valid(f.created_at, 'timestamptz')
						THEN abs(extract(epoch FROM c.created_at::timestamptz - f.created_at::timestamptz)) < 60 END
				)
			)
		ORDER BY (c.run_id = f.source_session_id) DESC NULLS LAST
		LIMIT 1
	) AS session_key
	FROM memory_facts f
	JOIN tedis t ON t.id = f.tedi_id AND t.organization_id = f.organization_id
	WHERE f.visibility = 'private'
		AND NOT (coalesce(t.scope, '') = 'personal' AND t.owner_user_id IS NOT NULL)
		AND (
			f.source_session_id LIKE '%:guest:%'
			OR (
				f.metadata ->> 'producer' IN ('afterTurn', 'entity-extraction')
				AND f.tedi_id IN (SELECT tedi_id FROM chat_decisions WHERE session_key LIKE 'agent:main:chat-%')
			)
		)
)
UPDATE memory_facts f
SET visibility = 'workspace',
	source_session_id = coalesce(c.session_key, f.source_session_id)
FROM chat_facts c
WHERE f.id = c.id
	AND (c.session_key IS NOT NULL OR f.source_session_id LIKE '%:guest:%');
--> statement-breakpoint
-- A summary built from such a memory repeats it.
UPDATE memory_facts f
SET visibility = 'workspace'
WHERE f.visibility IS DISTINCT FROM 'workspace'
	AND EXISTS (
		SELECT 1 FROM memory_fact_citations m
		JOIN memory_facts cited ON cited.id = m.cited_fact_id AND cited.organization_id = m.organization_id
		WHERE m.consolidated_fact_id = f.id AND m.organization_id = f.organization_id
			AND cited.visibility = 'workspace'
	);
