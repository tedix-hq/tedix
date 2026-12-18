-- tedix: destructive-reviewed Work-Item: 5f4c9376-cd19-42b2-8f85-1a33dad9392a
-- Mirrors the D1 migration of the same change (Work 5f4c9376). Approved by the
-- owner on 17 Dec 2026; production preflight on 18 Dec 2026 (Work efa065c0).
-- A. User configs, objective gates, approval rules and app navigation.
-- 1. User configs: revision 0 now means "no stored row" only.
UPDATE user_configs SET revision = 1 WHERE revision = 0;
--> statement-breakpoint
-- 2. Objective gates: graduation criteria get the complexity floor reads applied.
UPDATE tedi_objectives
SET gate_config = jsonb_set(gate_config, '{graduationCriteria,minComplexity}', '2'::jsonb)
WHERE jsonb_typeof(gate_config #> '{graduationCriteria}') = 'object'
  AND gate_config #> '{graduationCriteria,minComplexity}' IS NULL;
--> statement-breakpoint
UPDATE role_templates AS t
SET standing_objectives = (
  SELECT jsonb_agg(CASE
      WHEN jsonb_typeof(o.value #> '{gateConfig,graduationCriteria}') = 'object'
        AND o.value #> '{gateConfig,graduationCriteria,minComplexity}' IS NULL
      THEN jsonb_set(o.value, '{gateConfig,graduationCriteria,minComplexity}', '2'::jsonb)
      ELSE o.value END ORDER BY o.ordinality)
  FROM jsonb_array_elements(t.standing_objectives) WITH ORDINALITY AS o(value, ordinality))
WHERE jsonb_typeof(t.standing_objectives) = 'array'
  AND EXISTS (SELECT 1 FROM jsonb_array_elements(t.standing_objectives) AS o(value)
    WHERE jsonb_typeof(o.value #> '{gateConfig,graduationCriteria}') = 'object'
      AND o.value #> '{gateConfig,graduationCriteria,minComplexity}' IS NULL);
--> statement-breakpoint
-- 3. Approval rules: disable enabled broad Home-write standing approvals.
INSERT INTO os_approval_policy_revisions (organization_id, revision)
SELECT DISTINCT organization_id, 1 FROM os_approval_rules
WHERE enabled AND decision = 'approve' AND action_kind = 'home.tool_write'
  AND (COALESCE(tool_slug, '') = '' OR COALESCE(verb, '') = '')
ON CONFLICT (organization_id) DO UPDATE
SET revision = os_approval_policy_revisions.revision + 1;
--> statement-breakpoint
UPDATE os_approval_rules
SET enabled = false,
  disabled_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
WHERE enabled AND decision = 'approve' AND action_kind = 'home.tool_write'
  AND (COALESCE(tool_slug, '') = '' OR COALESCE(verb, '') = '');
--> statement-breakpoint
-- 4. App navigation: board-flagged feed and deck apps get their Work role,
--    then the flag goes from app revisions, blueprint revisions and the Work
--    onboarding policy. Manifests and definitions are JSON text here.
UPDATE os_gadget_revisions AS r
SET manifest = ((CASE
      WHEN s.m #> '{navigation,work}' IS NULL
        AND s.m #> '{navigation,board}' = 'true'::jsonb
        AND s.m ->> 'entry' = 'tedix:app/activity-feed'
      THEN jsonb_set(s.m, '{navigation,work}', '"feed"'::jsonb)
      WHEN s.m #> '{navigation,work}' IS NULL
        AND s.m #> '{navigation,board}' = 'true'::jsonb
        AND s.m ->> 'entry' = 'tedix:app/decision-deck'
      THEN jsonb_set(s.m, '{navigation,work}', '"deck"'::jsonb)
      ELSE s.m END) #- '{navigation,board}')::text
FROM (
  SELECT id, manifest::jsonb AS m FROM os_gadget_revisions
  WHERE manifest LIKE '%"board"%' AND pg_input_is_valid(manifest, 'jsonb')) AS s
WHERE r.id = s.id AND s.m #> '{navigation,board}' IS NOT NULL;
--> statement-breakpoint
UPDATE os_gadgets AS g
SET has_work_navigation = false
WHERE g.has_work_navigation
  AND NOT EXISTS (
    SELECT 1 FROM os_gadget_revisions AS r
    WHERE r.id = g.current_revision_id
      AND pg_input_is_valid(r.manifest, 'jsonb')
      AND ((r.manifest::jsonb) #>> '{navigation,work}' IN ('deck', 'feed')
        OR (r.manifest::jsonb) #>> '{navigation,sidebar}' IN ('computers', 'usage')));
--> statement-breakpoint
UPDATE os_blueprint_revisions AS b
SET definition = jsonb_set(s.d, '{gadgets}', (
  SELECT jsonb_agg(CASE
      WHEN e.value #> '{manifest,navigation,board}' IS NULL THEN e.value
      ELSE jsonb_set(e.value, '{manifest}', (CASE
      WHEN (e.value -> 'manifest') #> '{navigation,work}' IS NULL
        AND (e.value -> 'manifest') #> '{navigation,board}' = 'true'::jsonb
        AND (e.value -> 'manifest') ->> 'entry' = 'tedix:app/activity-feed'
      THEN jsonb_set((e.value -> 'manifest'), '{navigation,work}', '"feed"'::jsonb)
      WHEN (e.value -> 'manifest') #> '{navigation,work}' IS NULL
        AND (e.value -> 'manifest') #> '{navigation,board}' = 'true'::jsonb
        AND (e.value -> 'manifest') ->> 'entry' = 'tedix:app/decision-deck'
      THEN jsonb_set((e.value -> 'manifest'), '{navigation,work}', '"deck"'::jsonb)
      ELSE (e.value -> 'manifest') END) #- '{navigation,board}') END
    ORDER BY e.ordinality)
  FROM jsonb_array_elements(s.d -> 'gadgets') WITH ORDINALITY AS e(value, ordinality)))::text
FROM (
  SELECT id, definition::jsonb AS d FROM os_blueprint_revisions
  WHERE definition LIKE '%"board"%' AND pg_input_is_valid(definition, 'jsonb')) AS s
WHERE b.id = s.id
  AND jsonb_typeof(s.d -> 'gadgets') = 'array'
  AND EXISTS (SELECT 1 FROM jsonb_array_elements(s.d -> 'gadgets') AS e(value)
    WHERE e.value #> '{manifest,navigation,board}' IS NOT NULL);
--> statement-breakpoint
UPDATE policy_packs AS p
SET definition = jsonb_set(p.definition, '{workOnboarding,definition,gadgets}',
  (
  SELECT jsonb_agg(CASE
      WHEN e.value #> '{manifest,navigation,board}' IS NULL THEN e.value
      ELSE jsonb_set(e.value, '{manifest}', (CASE
      WHEN (e.value -> 'manifest') #> '{navigation,work}' IS NULL
        AND (e.value -> 'manifest') #> '{navigation,board}' = 'true'::jsonb
        AND (e.value -> 'manifest') ->> 'entry' = 'tedix:app/activity-feed'
      THEN jsonb_set((e.value -> 'manifest'), '{navigation,work}', '"feed"'::jsonb)
      WHEN (e.value -> 'manifest') #> '{navigation,work}' IS NULL
        AND (e.value -> 'manifest') #> '{navigation,board}' = 'true'::jsonb
        AND (e.value -> 'manifest') ->> 'entry' = 'tedix:app/decision-deck'
      THEN jsonb_set((e.value -> 'manifest'), '{navigation,work}', '"deck"'::jsonb)
      ELSE (e.value -> 'manifest') END) #- '{navigation,board}') END
    ORDER BY e.ordinality)
  FROM jsonb_array_elements(p.definition #> '{workOnboarding,definition,gadgets}') WITH ORDINALITY AS e(value, ordinality)))
WHERE jsonb_typeof(p.definition #> '{workOnboarding,definition,gadgets}') = 'array'
  AND EXISTS (SELECT 1 FROM jsonb_array_elements(p.definition #> '{workOnboarding,definition,gadgets}') AS e(value)
    WHERE e.value #> '{manifest,navigation,board}' IS NOT NULL);
--> statement-breakpoint
-- B. x402 payment networks: v1 names become CAIP-2 ids (mcp-16).
CREATE TABLE _x402_network_map (
  legacy text PRIMARY KEY,
  caip text NOT NULL,
  caip_id_part text NOT NULL
);
--> statement-breakpoint
INSERT INTO _x402_network_map (legacy, caip, caip_id_part) VALUES
  ('solana-devnet', 'solana:devnet', 'solana%3Adevnet'),
  ('solana-mainnet', 'solana:mainnet', 'solana%3Amainnet'),
  ('base-sepolia', 'eip155:84532', 'eip155%3A84532'),
  ('base', 'eip155:8453', 'eip155%3A8453'),
  ('ethereum', 'eip155:1', 'eip155%3A1'),
  ('sepolia', 'eip155:11155111', 'eip155%3A11155111');
--> statement-breakpoint
-- The owner's approval (17 Dec 2026) requires the stricter spending cap
-- wherever an old-name row has a CAIP-2 twin for the same target. The
-- production preflight found no such pair, so stop here instead of merging
-- if one has appeared since; merge it by hand and run again.
CREATE TABLE _x402_twin_guard (
  pairs bigint NOT NULL,
  CONSTRAINT x402_old_name_row_has_caip2_twin CHECK (pairs = 0)
);
--> statement-breakpoint
INSERT INTO _x402_twin_guard (pairs)
SELECT
  (SELECT count(*) FROM mcp_payment_policies AS p
    JOIN _x402_network_map AS m ON m.legacy = p.network
    WHERE EXISTS (SELECT 1 FROM mcp_payment_policies AS c
      WHERE c.organization_id = p.organization_id
        AND c.tedi_id IS NOT DISTINCT FROM p.tedi_id
        AND c.app_slug IS NOT DISTINCT FROM p.app_slug
        AND c.tool_id IS NOT DISTINCT FROM p.tool_id
        AND c.currency = p.currency
        AND c.network = m.caip))
  + (SELECT count(*) FROM mcp_payment_accounts AS a
    JOIN _x402_network_map AS m ON m.legacy = a.network
    WHERE EXISTS (SELECT 1 FROM mcp_payment_accounts AS c
      WHERE c.organization_id = a.organization_id
        AND c.tedi_id IS NOT DISTINCT FROM a.tedi_id
        AND c.app_slug IS NOT DISTINCT FROM a.app_slug
        AND c.asset = a.asset
        AND c.public_address = a.public_address
        AND c.network = m.caip));
--> statement-breakpoint
DROP TABLE _x402_twin_guard;
--> statement-breakpoint
-- 1. Budget policies: copy API-shaped old-name rows to their CAIP-2 id, point
--    their reservations at the copy and drop the original.
INSERT INTO mcp_payment_policies (
  id, organization_id, tedi_id, app_slug, tool_id, currency, network, enabled,
  max_amount, max_transaction_amount, allowed_recipients, allowed_tools,
  window_seconds, mode, created_by, updated_by, created_at, updated_at)
SELECT
  left(p.id, length(p.id) - length(p.network)) || m.caip_id_part,
  p.organization_id, p.tedi_id, p.app_slug, p.tool_id, p.currency, m.caip,
  p.enabled, p.max_amount, p.max_transaction_amount, p.allowed_recipients,
  p.allowed_tools, p.window_seconds, p.mode, p.created_by, p.updated_by,
  p.created_at, p.updated_at
FROM mcp_payment_policies AS p
JOIN _x402_network_map AS m ON m.legacy = p.network
WHERE p.id LIKE 'mcp-payment-policy:%'
  AND right(p.id, length(p.network) + 1) = ':' || p.network
  AND NOT EXISTS (
    SELECT 1 FROM mcp_payment_policies AS c
    WHERE c.organization_id = p.organization_id
      AND c.tedi_id IS NOT DISTINCT FROM p.tedi_id
      AND c.app_slug IS NOT DISTINCT FROM p.app_slug
      AND c.tool_id IS NOT DISTINCT FROM p.tool_id
      AND c.currency = p.currency
      AND c.network = m.caip)
ON CONFLICT DO NOTHING;
--> statement-breakpoint
UPDATE mcp_payment_reservations AS r
SET policy_id = (
  SELECT c.id
  FROM mcp_payment_policies AS p
  JOIN _x402_network_map AS m ON m.legacy = p.network
  JOIN mcp_payment_policies AS c
    ON c.organization_id = p.organization_id
    AND c.tedi_id IS NOT DISTINCT FROM p.tedi_id
    AND c.app_slug IS NOT DISTINCT FROM p.app_slug
    AND c.tool_id IS NOT DISTINCT FROM p.tool_id
    AND c.currency = p.currency
    AND c.network = m.caip
  WHERE p.id = r.policy_id
  ORDER BY c.updated_at DESC, c.id
  LIMIT 1)
WHERE r.policy_id IN (
  SELECT p.id
  FROM mcp_payment_policies AS p
  JOIN _x402_network_map AS m ON m.legacy = p.network
  JOIN mcp_payment_policies AS c
    ON c.organization_id = p.organization_id
    AND c.tedi_id IS NOT DISTINCT FROM p.tedi_id
    AND c.app_slug IS NOT DISTINCT FROM p.app_slug
    AND c.tool_id IS NOT DISTINCT FROM p.tool_id
    AND c.currency = p.currency
    AND c.network = m.caip);
--> statement-breakpoint
DELETE FROM mcp_payment_policies AS p
USING _x402_network_map AS m
WHERE m.legacy = p.network
  AND EXISTS (
    SELECT 1 FROM mcp_payment_policies AS c
    WHERE c.organization_id = p.organization_id
      AND c.tedi_id IS NOT DISTINCT FROM p.tedi_id
      AND c.app_slug IS NOT DISTINCT FROM p.app_slug
      AND c.tool_id IS NOT DISTINCT FROM p.tool_id
      AND c.currency = p.currency
      AND c.network = m.caip);
--> statement-breakpoint
UPDATE mcp_payment_policies AS p
SET network = m.caip
FROM _x402_network_map AS m
WHERE m.legacy = p.network;
--> statement-breakpoint
-- 2. Payment accounts: the network is the fifth id segment, after
--    organization, tedi (or "org") and app (or "*").
INSERT INTO mcp_payment_accounts (
  id, organization_id, tedi_id, app_slug, label, network, asset,
  public_address, status, custody_mode, signer_provider, metadata,
  created_by, updated_by, created_at, updated_at)
SELECT
  k.prefix || m.caip_id_part
    || substr(a.id, length(k.prefix) + length(a.network) + 1),
  a.organization_id, a.tedi_id, a.app_slug, a.label, m.caip, a.asset,
  a.public_address, a.status, a.custody_mode, a.signer_provider, a.metadata,
  a.created_by, a.updated_by, a.created_at, a.updated_at
FROM mcp_payment_accounts AS a
JOIN _x402_network_map AS m ON m.legacy = a.network
CROSS JOIN LATERAL (
  SELECT 'mcp-payment-account:' || a.organization_id || ':'
    || coalesce(a.tedi_id, 'org') || ':' || coalesce(a.app_slug, '*') || ':'
    AS prefix) AS k
WHERE left(a.id, length(k.prefix) + length(a.network) + 1)
    = k.prefix || a.network || ':'
  AND NOT EXISTS (
    SELECT 1 FROM mcp_payment_accounts AS c
    WHERE c.organization_id = a.organization_id
      AND c.tedi_id IS NOT DISTINCT FROM a.tedi_id
      AND c.app_slug IS NOT DISTINCT FROM a.app_slug
      AND c.asset = a.asset
      AND c.public_address = a.public_address
      AND c.network = m.caip)
ON CONFLICT DO NOTHING;
--> statement-breakpoint
UPDATE mcp_payment_reservations AS r
SET account_id = (
  SELECT c.id
  FROM mcp_payment_accounts AS a
  JOIN _x402_network_map AS m ON m.legacy = a.network
  JOIN mcp_payment_accounts AS c
    ON c.organization_id = a.organization_id
    AND c.tedi_id IS NOT DISTINCT FROM a.tedi_id
    AND c.app_slug IS NOT DISTINCT FROM a.app_slug
    AND c.asset = a.asset
    AND c.public_address = a.public_address
    AND c.network = m.caip
  WHERE a.id = r.account_id
  ORDER BY c.updated_at DESC, c.id
  LIMIT 1)
WHERE r.account_id IN (
  SELECT a.id
  FROM mcp_payment_accounts AS a
  JOIN _x402_network_map AS m ON m.legacy = a.network
  JOIN mcp_payment_accounts AS c
    ON c.organization_id = a.organization_id
    AND c.tedi_id IS NOT DISTINCT FROM a.tedi_id
    AND c.app_slug IS NOT DISTINCT FROM a.app_slug
    AND c.asset = a.asset
    AND c.public_address = a.public_address
    AND c.network = m.caip);
--> statement-breakpoint
DELETE FROM mcp_payment_accounts AS a
USING _x402_network_map AS m
WHERE m.legacy = a.network
  AND EXISTS (
    SELECT 1 FROM mcp_payment_accounts AS c
    WHERE c.organization_id = a.organization_id
      AND c.tedi_id IS NOT DISTINCT FROM a.tedi_id
      AND c.app_slug IS NOT DISTINCT FROM a.app_slug
      AND c.asset = a.asset
      AND c.public_address = a.public_address
      AND c.network = m.caip);
--> statement-breakpoint
UPDATE mcp_payment_accounts AS a
SET network = m.caip
FROM _x402_network_map AS m
WHERE m.legacy = a.network;
--> statement-breakpoint
-- 3. Ledger rows: budget windows, the settle-within-budget guard, spend
--    summaries and receipt replay match on network. JSON snapshots inside
--    events stay as written.
UPDATE mcp_payment_events AS e
SET network = m.caip
FROM _x402_network_map AS m
WHERE m.legacy = e.network;
--> statement-breakpoint
UPDATE mcp_payment_reservations AS r
SET network = m.caip
FROM _x402_network_map AS m
WHERE m.legacy = r.network;
--> statement-breakpoint
-- 4. Tool payment settings in app_tools.meta and app_tools.config.
UPDATE app_tools AS t
SET meta = jsonb_set(t.meta, '{x-tedix/payment,network}', to_jsonb(m.caip))
FROM _x402_network_map AS m
WHERE jsonb_typeof(t.meta) = 'object'
  AND t.meta #>> '{x-tedix/payment,network}' = m.legacy;
--> statement-breakpoint
UPDATE app_tools AS t
SET config = jsonb_set(t.config, '{x-tedix/payment,network}', to_jsonb(m.caip))
FROM _x402_network_map AS m
WHERE jsonb_typeof(t.config) = 'object'
  AND t.config #>> '{x-tedix/payment,network}' = m.legacy;
--> statement-breakpoint
UPDATE app_tools AS t
SET config = jsonb_set(t.config, '{payment,network}', to_jsonb(m.caip))
FROM _x402_network_map AS m
WHERE jsonb_typeof(t.config) = 'object'
  AND t.config #>> '{payment,network}' = m.legacy;
--> statement-breakpoint
DROP TABLE _x402_network_map;
--> statement-breakpoint
-- C. Tenant tool policies: legacy rows and unknown-subject fences (clients-18,
--    mcp-24).
UPDATE tenant_tool_policies AS p
SET revoked_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
WHERE p.revoked_at IS NULL
  AND EXISTS (
    SELECT 1 FROM tenant_tool_policy_mount_revisions AS unknown
    WHERE unknown.organization_id = p.organization_id
      AND unknown.root_app_id = p.root_app_id
      AND unknown.mounted_tool_id = p.mounted_tool_id
      AND unknown.subject_key IS NULL
      AND unknown.sequence = (
        SELECT MAX(u2.sequence) FROM tenant_tool_policy_mount_revisions AS u2
        WHERE u2.organization_id = unknown.organization_id
          AND u2.root_app_id = unknown.root_app_id
          AND u2.mounted_tool_id = unknown.mounted_tool_id
          AND u2.subject_key IS NULL)
      AND NOT EXISTS (
        SELECT 1 FROM tenant_tool_policy_mount_revisions AS retired
        WHERE retired.organization_id = unknown.organization_id
          AND retired.root_app_id = unknown.root_app_id
          AND retired.mounted_tool_id = unknown.mounted_tool_id
          AND retired.retired_unknown_sequence = unknown.sequence));
--> statement-breakpoint
UPDATE tenant_tool_policies
SET effect = jsonb_build_object(
  'disposition', CASE WHEN effect->'autoApprove' = 'true'::jsonb THEN 'allow' ELSE 'ask' END,
  'riskTier', effect->'riskTier',
  'blastRadius', effect->'blastRadius')
WHERE jsonb_typeof(effect->'autoApprove') = 'boolean'
  AND effect->'disposition' IS NULL
  AND effect->>'riskTier' = 'bounded_write'
  AND effect->>'blastRadius' = 'single_resource';
--> statement-breakpoint
UPDATE tenant_tool_policies
SET policy_set = jsonb_build_object(
  'evaluatorVersion', 1,
  'defaultDisposition', 'ask',
  'rules', jsonb_build_array(jsonb_build_object(
    'id', 'rule-1', 'predicate', predicate, 'effect', effect)))
WHERE (policy_set IS NULL OR jsonb_typeof(policy_set) = 'null')
  AND jsonb_typeof(effect->'disposition') = 'string';
--> statement-breakpoint
DELETE FROM tenant_tool_policies AS p
WHERE COALESCE(jsonb_typeof(p.mount_descriptor), 'null') <> 'object'
  OR COALESCE(p.mount_descriptor->>'kind', '') NOT IN ('profile', 'machine', 'native_rpc')
  OR COALESCE(jsonb_typeof(p.policy_set), 'null') <> 'object'
  OR EXISTS (
    SELECT 1 FROM tenant_tool_policy_mount_revisions AS fence
    WHERE fence.policy_id = p.id
      AND fence.organization_id = p.organization_id
      AND fence.subject_key IS NULL);
--> statement-breakpoint
DELETE FROM tenant_tool_policy_mount_revisions WHERE subject_key IS NULL;
--> statement-breakpoint
UPDATE tenant_tool_policy_mount_revisions
SET retired_unknown_sequence = NULL
WHERE retired_unknown_sequence IS NOT NULL;
