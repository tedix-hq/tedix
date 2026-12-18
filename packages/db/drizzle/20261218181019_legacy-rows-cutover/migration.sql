-- tedix: destructive-reviewed Work-Item: 5f4c9376-cd19-42b2-8f85-1a33dad9392a
-- Move stored rows off old shapes so the read paths that translated them can
-- go (Work 5f4c9376). Approved by the owner on 17 Dec 2026; production
-- preflight on 18 Dec 2026 (Work efa065c0).
-- A. User configs, objective gates, approval rules and app navigation.
-- 1. User configs: every write now starts at revision 1 and counts up, so 0
--    means "no stored row" to a compare-and-swap caller. Rows written before
--    that sit at 0; give them the first revision.
UPDATE user_configs SET revision = 1 WHERE revision = 0;
--> statement-breakpoint
-- 2. Objective gates: graduation criteria written before the complexity
--    floor get the floor reads applied (2).
UPDATE tedi_objectives
SET gate_config = json_set(gate_config, '$.graduationCriteria.minComplexity', 2)
WHERE CASE WHEN json_valid(gate_config) THEN
    json_type(gate_config, '$.graduationCriteria') = 'object'
    AND json_type(gate_config, '$.graduationCriteria.minComplexity') IS NULL
  ELSE 0 END;
--> statement-breakpoint
UPDATE role_templates
SET standing_objectives = (
  SELECT json_group_array(json(value)) FROM (
    SELECT CASE
        WHEN json_type(o.value, '$.gateConfig.graduationCriteria') = 'object'
          AND json_type(o.value, '$.gateConfig.graduationCriteria.minComplexity') IS NULL
        THEN json_set(o.value, '$.gateConfig.graduationCriteria.minComplexity', 2)
        ELSE o.value END AS value
    FROM json_each(role_templates.standing_objectives) AS o
    ORDER BY o.key))
WHERE CASE WHEN json_valid(standing_objectives) AND json_type(standing_objectives) = 'array' THEN
    EXISTS (SELECT 1 FROM json_each(role_templates.standing_objectives) AS o
      WHERE json_type(o.value, '$.gateConfig.graduationCriteria') = 'object'
        AND json_type(o.value, '$.gateConfig.graduationCriteria.minComplexity') IS NULL)
  ELSE 0 END;
--> statement-breakpoint
-- 3. Approval rules: an enabled standing approval for Home writes without an
--    exact tool and verb never approved anything; disable it (it stays
--    listable for audit) and advance each affected organization's policy.
INSERT INTO os_approval_policy_revisions (organization_id, revision)
SELECT DISTINCT organization_id, 1 FROM os_approval_rules
WHERE enabled = 1 AND decision = 'approve' AND action_kind = 'home.tool_write'
  AND (tool_slug IS NULL OR tool_slug = '' OR verb IS NULL OR verb = '')
ON CONFLICT (organization_id) DO UPDATE SET revision = revision + 1;
--> statement-breakpoint
UPDATE os_approval_rules
SET enabled = 0, disabled_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE enabled = 1 AND decision = 'approve' AND action_kind = 'home.tool_write'
  AND (tool_slug IS NULL OR tool_slug = '' OR verb IS NULL OR verb = '');
--> statement-breakpoint
-- 4. App navigation: the board flag opened the Activity feed or Decision
--    deck as a Work tab; give those apps the matching Work role, then drop
--    the flag from app revisions, blueprint revisions and the Work onboarding
--    policy.
UPDATE os_gadget_revisions
SET manifest = json_remove(CASE
    WHEN json_type(manifest, '$.navigation.work') IS NULL
      AND json_extract(manifest, '$.entry') = 'tedix:app/activity-feed'
      AND json_extract(manifest, '$.navigation.board') = 1
    THEN json_set(manifest, '$.navigation.work', 'feed')
    WHEN json_type(manifest, '$.navigation.work') IS NULL
      AND json_extract(manifest, '$.entry') = 'tedix:app/decision-deck'
      AND json_extract(manifest, '$.navigation.board') = 1
    THEN json_set(manifest, '$.navigation.work', 'deck')
    ELSE manifest END, '$.navigation.board')
WHERE CASE WHEN json_valid(manifest) THEN
    json_type(manifest, '$.navigation.board') IS NOT NULL
  ELSE 0 END;
--> statement-breakpoint
UPDATE os_gadgets
SET has_work_navigation = 0
WHERE has_work_navigation = 1
  AND NOT EXISTS (
    SELECT 1 FROM os_gadget_revisions AS r
    WHERE r.id = os_gadgets.current_revision_id
      AND json_valid(r.manifest)
      AND (json_extract(r.manifest, '$.navigation.work') IN ('deck', 'feed')
        OR json_extract(r.manifest, '$.navigation.sidebar') IN ('computers', 'usage')));
--> statement-breakpoint
UPDATE os_blueprint_revisions
SET definition = json_set(definition, '$.gadgets', (
  SELECT json_group_array(json(value)) FROM (
    SELECT CASE
        WHEN json_type(g.value, '$.manifest.navigation.board') IS NULL THEN g.value
        ELSE json_remove(CASE
            WHEN json_type(g.value, '$.manifest.navigation.work') IS NULL
              AND json_extract(g.value, '$.manifest.entry') = 'tedix:app/activity-feed'
              AND json_extract(g.value, '$.manifest.navigation.board') = 1
            THEN json_set(g.value, '$.manifest.navigation.work', 'feed')
            WHEN json_type(g.value, '$.manifest.navigation.work') IS NULL
              AND json_extract(g.value, '$.manifest.entry') = 'tedix:app/decision-deck'
              AND json_extract(g.value, '$.manifest.navigation.board') = 1
            THEN json_set(g.value, '$.manifest.navigation.work', 'deck')
            ELSE g.value END, '$.manifest.navigation.board') END AS value
    FROM json_each(os_blueprint_revisions.definition, '$.gadgets') AS g
    ORDER BY g.key)))
WHERE CASE WHEN json_valid(definition) AND json_type(definition, '$.gadgets') = 'array' THEN
    EXISTS (SELECT 1 FROM json_each(os_blueprint_revisions.definition, '$.gadgets') AS g
      WHERE json_type(g.value, '$.manifest.navigation.board') IS NOT NULL)
  ELSE 0 END;
--> statement-breakpoint
UPDATE policy_packs
SET definition = json_set(definition, '$.workOnboarding.definition.gadgets', (
  SELECT json_group_array(json(value)) FROM (
    SELECT CASE
        WHEN json_type(g.value, '$.manifest.navigation.board') IS NULL THEN g.value
        ELSE json_remove(CASE
            WHEN json_type(g.value, '$.manifest.navigation.work') IS NULL
              AND json_extract(g.value, '$.manifest.entry') = 'tedix:app/activity-feed'
              AND json_extract(g.value, '$.manifest.navigation.board') = 1
            THEN json_set(g.value, '$.manifest.navigation.work', 'feed')
            WHEN json_type(g.value, '$.manifest.navigation.work') IS NULL
              AND json_extract(g.value, '$.manifest.entry') = 'tedix:app/decision-deck'
              AND json_extract(g.value, '$.manifest.navigation.board') = 1
            THEN json_set(g.value, '$.manifest.navigation.work', 'deck')
            ELSE g.value END, '$.manifest.navigation.board') END AS value
    FROM json_each(policy_packs.definition, '$.workOnboarding.definition.gadgets') AS g
    ORDER BY g.key)))
WHERE CASE WHEN json_valid(definition)
    AND json_type(definition, '$.workOnboarding.definition.gadgets') = 'array' THEN
    EXISTS (SELECT 1 FROM json_each(policy_packs.definition, '$.workOnboarding.definition.gadgets') AS g
      WHERE json_type(g.value, '$.manifest.navigation.board') IS NOT NULL)
  ELSE 0 END;
--> statement-breakpoint
-- B. x402 payment networks: v1 names become CAIP-2 ids (mcp-16).
CREATE TABLE _x402_network_map (
  legacy TEXT PRIMARY KEY NOT NULL,
  caip TEXT NOT NULL,
  caip_id_part TEXT NOT NULL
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
  pairs INTEGER NOT NULL,
  CONSTRAINT x402_old_name_row_has_caip2_twin CHECK (pairs = 0)
);
--> statement-breakpoint
INSERT INTO _x402_twin_guard (pairs)
SELECT
  (SELECT count(*) FROM mcp_payment_policies AS p
    JOIN _x402_network_map AS m ON m.legacy = p.network
    WHERE EXISTS (SELECT 1 FROM mcp_payment_policies AS c
      WHERE c.organization_id = p.organization_id
        AND c.tedi_id IS p.tedi_id
        AND c.app_slug IS p.app_slug
        AND c.tool_id IS p.tool_id
        AND c.currency = p.currency
        AND c.network = m.caip))
  + (SELECT count(*) FROM mcp_payment_accounts AS a
    JOIN _x402_network_map AS m ON m.legacy = a.network
    WHERE EXISTS (SELECT 1 FROM mcp_payment_accounts AS c
      WHERE c.organization_id = a.organization_id
        AND c.tedi_id IS a.tedi_id
        AND c.app_slug IS a.app_slug
        AND c.asset = a.asset
        AND c.public_address = a.public_address
        AND c.network = m.caip));
--> statement-breakpoint
DROP TABLE _x402_twin_guard;
--> statement-breakpoint
-- 1. Budget policies. The API upserts by an id that ends in the encoded
--    network, so a row keeps working only under its CAIP-2 id. Copy each
--    API-shaped old-name row to that id, point its reservations at the copy
--    and drop the original.
INSERT OR IGNORE INTO mcp_payment_policies (
  id, organization_id, tedi_id, app_slug, tool_id, currency, network, enabled,
  max_amount, max_transaction_amount, allowed_recipients, allowed_tools,
  window_seconds, mode, created_by, updated_by, created_at, updated_at)
SELECT
  substr(p.id, 1, length(p.id) - length(p.network)) || m.caip_id_part,
  p.organization_id, p.tedi_id, p.app_slug, p.tool_id, p.currency, m.caip,
  p.enabled, p.max_amount, p.max_transaction_amount, p.allowed_recipients,
  p.allowed_tools, p.window_seconds, p.mode, p.created_by, p.updated_by,
  p.created_at, p.updated_at
FROM mcp_payment_policies AS p
JOIN _x402_network_map AS m ON m.legacy = p.network
WHERE p.id LIKE 'mcp-payment-policy:%'
  AND substr(p.id, -length(p.network) - 1) = ':' || p.network
  AND NOT EXISTS (
    SELECT 1 FROM mcp_payment_policies AS c
    WHERE c.organization_id = p.organization_id
      AND c.tedi_id IS p.tedi_id
      AND c.app_slug IS p.app_slug
      AND c.tool_id IS p.tool_id
      AND c.currency = p.currency
      AND c.network = m.caip);
--> statement-breakpoint
UPDATE mcp_payment_reservations
SET policy_id = (
  SELECT c.id
  FROM mcp_payment_policies AS p
  JOIN _x402_network_map AS m ON m.legacy = p.network
  JOIN mcp_payment_policies AS c
    ON c.organization_id = p.organization_id
    AND c.tedi_id IS p.tedi_id
    AND c.app_slug IS p.app_slug
    AND c.tool_id IS p.tool_id
    AND c.currency = p.currency
    AND c.network = m.caip
  WHERE p.id = mcp_payment_reservations.policy_id
  ORDER BY c.updated_at DESC, c.id
  LIMIT 1)
WHERE policy_id IN (
  SELECT p.id
  FROM mcp_payment_policies AS p
  JOIN _x402_network_map AS m ON m.legacy = p.network
  JOIN mcp_payment_policies AS c
    ON c.organization_id = p.organization_id
    AND c.tedi_id IS p.tedi_id
    AND c.app_slug IS p.app_slug
    AND c.tool_id IS p.tool_id
    AND c.currency = p.currency
    AND c.network = m.caip);
--> statement-breakpoint
DELETE FROM mcp_payment_policies
WHERE id IN (
  SELECT p.id
  FROM mcp_payment_policies AS p
  JOIN _x402_network_map AS m ON m.legacy = p.network
  JOIN mcp_payment_policies AS c
    ON c.organization_id = p.organization_id
    AND c.tedi_id IS p.tedi_id
    AND c.app_slug IS p.app_slug
    AND c.tool_id IS p.tool_id
    AND c.currency = p.currency
    AND c.network = m.caip);
--> statement-breakpoint
-- Rows whose id is not API-shaped keep their id.
UPDATE mcp_payment_policies
SET network = (SELECT m.caip FROM _x402_network_map AS m
  WHERE m.legacy = mcp_payment_policies.network)
WHERE network IN (SELECT legacy FROM _x402_network_map);
--> statement-breakpoint
-- 2. Payment accounts: same treatment. The network is the fifth id segment,
--    after organization, tedi (or "org") and app (or "*").
INSERT OR IGNORE INTO mcp_payment_accounts (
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
JOIN (
  SELECT id AS account_id,
    'mcp-payment-account:' || organization_id || ':'
      || coalesce(tedi_id, 'org') || ':' || coalesce(app_slug, '*') || ':'
      AS prefix
  FROM mcp_payment_accounts) AS k ON k.account_id = a.id
WHERE substr(a.id, 1, length(k.prefix) + length(a.network) + 1)
    = k.prefix || a.network || ':'
  AND NOT EXISTS (
    SELECT 1 FROM mcp_payment_accounts AS c
    WHERE c.organization_id = a.organization_id
      AND c.tedi_id IS a.tedi_id
      AND c.app_slug IS a.app_slug
      AND c.asset = a.asset
      AND c.public_address = a.public_address
      AND c.network = m.caip);
--> statement-breakpoint
UPDATE mcp_payment_reservations
SET account_id = (
  SELECT c.id
  FROM mcp_payment_accounts AS a
  JOIN _x402_network_map AS m ON m.legacy = a.network
  JOIN mcp_payment_accounts AS c
    ON c.organization_id = a.organization_id
    AND c.tedi_id IS a.tedi_id
    AND c.app_slug IS a.app_slug
    AND c.asset = a.asset
    AND c.public_address = a.public_address
    AND c.network = m.caip
  WHERE a.id = mcp_payment_reservations.account_id
  ORDER BY c.updated_at DESC, c.id
  LIMIT 1)
WHERE account_id IN (
  SELECT a.id
  FROM mcp_payment_accounts AS a
  JOIN _x402_network_map AS m ON m.legacy = a.network
  JOIN mcp_payment_accounts AS c
    ON c.organization_id = a.organization_id
    AND c.tedi_id IS a.tedi_id
    AND c.app_slug IS a.app_slug
    AND c.asset = a.asset
    AND c.public_address = a.public_address
    AND c.network = m.caip);
--> statement-breakpoint
DELETE FROM mcp_payment_accounts
WHERE id IN (
  SELECT a.id
  FROM mcp_payment_accounts AS a
  JOIN _x402_network_map AS m ON m.legacy = a.network
  JOIN mcp_payment_accounts AS c
    ON c.organization_id = a.organization_id
    AND c.tedi_id IS a.tedi_id
    AND c.app_slug IS a.app_slug
    AND c.asset = a.asset
    AND c.public_address = a.public_address
    AND c.network = m.caip);
--> statement-breakpoint
UPDATE mcp_payment_accounts
SET network = (SELECT m.caip FROM _x402_network_map AS m
  WHERE m.legacy = mcp_payment_accounts.network)
WHERE network IN (SELECT legacy FROM _x402_network_map);
--> statement-breakpoint
-- 3. Ledger rows. Budget windows, the settle-within-budget guard, spend
--    summaries and receipt replay all match on the network column, so old
--    rows must carry the new id or post-cutover spend restarts at zero.
--    JSON snapshots inside events (requirements, payment_response,
--    budget_policy, budget_decision) are historical and stay as written.
UPDATE mcp_payment_events
SET network = (SELECT m.caip FROM _x402_network_map AS m
  WHERE m.legacy = mcp_payment_events.network)
WHERE network IN (SELECT legacy FROM _x402_network_map);
--> statement-breakpoint
UPDATE mcp_payment_reservations
SET network = (SELECT m.caip FROM _x402_network_map AS m
  WHERE m.legacy = mcp_payment_reservations.network)
WHERE network IN (SELECT legacy FROM _x402_network_map);
--> statement-breakpoint
-- 4. Tool payment settings in app_tools.meta and app_tools.config.
UPDATE app_tools
SET meta = json_set(meta, '$."x-tedix/payment".network', (
  SELECT m.caip FROM _x402_network_map AS m
  WHERE m.legacy = json_extract(app_tools.meta, '$."x-tedix/payment".network')))
WHERE CASE WHEN json_valid(meta) THEN
    json_extract(meta, '$."x-tedix/payment".network')
      IN (SELECT legacy FROM _x402_network_map)
  ELSE 0 END;
--> statement-breakpoint
UPDATE app_tools
SET config = json_set(config, '$."x-tedix/payment".network', (
  SELECT m.caip FROM _x402_network_map AS m
  WHERE m.legacy = json_extract(app_tools.config, '$."x-tedix/payment".network')))
WHERE CASE WHEN json_valid(config) THEN
    json_extract(config, '$."x-tedix/payment".network')
      IN (SELECT legacy FROM _x402_network_map)
  ELSE 0 END;
--> statement-breakpoint
UPDATE app_tools
SET config = json_set(config, '$.payment.network', (
  SELECT m.caip FROM _x402_network_map AS m
  WHERE m.legacy = json_extract(app_tools.config, '$.payment.network')))
WHERE CASE WHEN json_valid(config) THEN
    json_extract(config, '$.payment.network')
      IN (SELECT legacy FROM _x402_network_map)
  ELSE 0 END;
--> statement-breakpoint
DROP TABLE _x402_network_map;
--> statement-breakpoint
-- C. Tenant tool policies: legacy rows and unknown-subject fences (clients-18,
--    mcp-24).
-- 1. Revoke still-active rules on a mount whose latest unknown-subject fence is unretired.
UPDATE tenant_tool_policies
SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE revoked_at IS NULL
  AND EXISTS (
    SELECT 1 FROM tenant_tool_policy_mount_revisions AS unknown
    WHERE unknown.organization_id = tenant_tool_policies.organization_id
      AND unknown.root_app_id = tenant_tool_policies.root_app_id
      AND unknown.mounted_tool_id = tenant_tool_policies.mounted_tool_id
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
-- 2. Legacy effect -> {disposition, riskTier, blastRadius}.
UPDATE tenant_tool_policies
SET effect = json_object(
  'disposition', CASE json_type(effect, '$.autoApprove') WHEN 'true' THEN 'allow' ELSE 'ask' END,
  'riskTier', json_extract(effect, '$.riskTier'),
  'blastRadius', json_extract(effect, '$.blastRadius'))
WHERE CASE WHEN json_valid(effect) THEN
    json_type(effect, '$.autoApprove') IN ('true', 'false')
    AND json_type(effect, '$.disposition') IS NULL
    AND json_extract(effect, '$.riskTier') = 'bounded_write'
    AND json_extract(effect, '$.blastRadius') = 'single_resource'
  ELSE 0 END;
--> statement-breakpoint
-- 3. Fill a missing policy set from predicate + effect.
UPDATE tenant_tool_policies
SET policy_set = json_object(
  'evaluatorVersion', 1,
  'defaultDisposition', 'ask',
  'rules', json_array(json_object(
    'id', 'rule-1',
    'predicate', json(predicate),
    'effect', json(effect))))
WHERE (policy_set IS NULL
    OR CASE WHEN json_valid(policy_set) THEN json_type(policy_set) = 'null' ELSE 0 END)
  AND CASE WHEN json_valid(effect) THEN json_type(effect, '$.disposition') = 'text' ELSE 0 END
  AND json_valid(predicate);
--> statement-breakpoint
-- 4. Delete rows with no reviewed subject, unmappable effect, or own fence without subject key.
DELETE FROM tenant_tool_policies
WHERE NOT CASE WHEN json_valid(mount_descriptor) THEN
    COALESCE(json_extract(mount_descriptor, '$.kind') IN ('profile', 'machine', 'native_rpc'), 0)
  ELSE 0 END
  OR policy_set IS NULL
  OR NOT CASE WHEN json_valid(policy_set) THEN json_type(policy_set) = 'object' ELSE 0 END
  OR EXISTS (
    SELECT 1 FROM tenant_tool_policy_mount_revisions AS fence
    WHERE fence.policy_id = tenant_tool_policies.id
      AND fence.organization_id = tenant_tool_policies.organization_id
      AND fence.subject_key IS NULL);
--> statement-breakpoint
-- 5. Delete unknown-subject fences.
DELETE FROM tenant_tool_policy_mount_revisions WHERE subject_key IS NULL;
--> statement-breakpoint
-- 6. Retirement markers pointed only at the fences removed above.
UPDATE tenant_tool_policy_mount_revisions
SET retired_unknown_sequence = NULL
WHERE retired_unknown_sequence IS NOT NULL;
