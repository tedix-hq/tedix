-- For a few hours "New chats start on" was kept in the runner policy, next to
-- the default chat model an organization already had. Keep that one setting.
UPDATE organizations o
SET metadata = jsonb_set(
	coalesce(o.metadata, '{}'::jsonb),
	'{chatModels}',
	coalesce(nullif(o.metadata -> 'chatModels', 'null'::jsonb), '{"hiddenRefs":[],"order":[]}'::jsonb)
		|| jsonb_build_object('defaultRef', p.ref, 'defaultOwnRef', p.ref)
)
FROM (
	SELECT DISTINCT ON (organization_id) organization_id, policy ->> 'newChatModelRef' AS ref
	FROM runner_policy_revisions
	ORDER BY organization_id, revision DESC
) p
WHERE p.organization_id = o.id AND p.ref IS NOT NULL;
--> statement-breakpoint
UPDATE runner_policy_revisions
SET policy = policy - 'newChatModelRef' - 'newChatModelOfferDismissed'
WHERE policy ? 'newChatModelRef' OR policy ? 'newChatModelOfferDismissed';
