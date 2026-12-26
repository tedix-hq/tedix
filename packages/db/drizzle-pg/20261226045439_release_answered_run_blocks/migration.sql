-- Once for Work still on hold after the request its run raised was accepted.
-- New acceptances release the Work in the write that saves them
-- (runBlockAnswerStatements); this makes the same change and hands the saved
-- answer to the next run. Start dates and refused requests are not touched.
UPDATE work_items AS w
SET metadata = jsonb_set(
	CASE WHEN coalesce(w.metadata #>> '{decisionContinuation,at}', '') < r.responded_at
		THEN jsonb_set(w.metadata, '{decisionContinuation}', jsonb_build_object(
			'kind', 'answer', 'requestId', q.id, 'responseId', r.id,
			'at', r.responded_at, 'body', left(r.body, 4000)))
		ELSE w.metadata END,
	'{runBlock}',
	w.metadata -> 'runBlock' || jsonb_build_object(
		'kind', 'answered', 'answeredKind', w.metadata #>> '{runBlock,kind}',
		'answeredAt', r.responded_at))
FROM work_interactions AS q
JOIN work_interaction_responses AS r ON r.org_id = q.org_id AND r.interaction_id = q.id
	AND r.resolves_request AND r.response_kind = 'handoff_accepted'
	AND lower(trim(r.body)) <> 'stop'
WHERE q.org_id = w.org_id AND q.work_item_id = w.id
	AND q.id = w.metadata #>> '{runBlock,interactionId}'
	AND q.status = 'resolved' AND q.kind = 'handoff' AND q.source = 'work-run-block'
	AND w.disposition = 'accepted'
	AND w.metadata #>> '{runBlock,kind}' IN ('capability', 'approval', 'done')
	AND w.metadata #>> '{runBlock,version}' = w.version::text;
