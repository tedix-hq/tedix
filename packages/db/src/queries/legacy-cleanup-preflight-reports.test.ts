import { sql } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPGlite } from "../test/pglite-facade";
import {
	readCmsDocsPreflight,
	readColumnFixPreflight,
	readIdentityPreflight,
	readMemoryPreflight,
	readOrganizationStoreCounts,
	readSettingsPolicyPreflight,
} from "./legacy-cleanup-preflight-reports";

async function fixture() {
	const pg = await createMigratedPGlite();
	onTestFinished(pg.close);
	const db = pg.db;
	await db.run(sql`INSERT INTO organizations (id, name, slug, descope_tenant_id, features)
		VALUES ('org-a', 'A', 'a', 'tenant-a', '{"os": true}'), ('org-b', 'B', 'b', 'tenant-b', '{}')`);
	await db.run(sql`INSERT INTO mcp_payment_policies (id, organization_id, network, max_amount, max_transaction_amount)
		VALUES ('mcp-payment-policy:org-a:solana-devnet', 'org-a', 'solana-devnet', '5', NULL),
			('mcp-payment-policy:org-a:solana%3Adevnet', 'org-a', 'solana:devnet', '10', '1')`);
	await db.run(sql`INSERT INTO user_configs (id, user_id, namespace, key, value, revision)
		VALUES ('config-1', 'user-1', 'ns', 'k', '{}', 0)`);
	await db.run(sql`INSERT INTO memory_facts (id, organization_id, content, fact_type, topic_key, archived_at)
		VALUES ('fact-1', 'org-a', 'proof', 'observation', 'fictional:orchard-memory-proof-20261018', NULL),
			('fact-2', 'org-a', 'proof', 'observation', 'fictional:orchard-memory-proof-20261018:2', '2026-11-01'),
			('fact-3', 'org-a', 'real', 'observation', 'fictional:orchard-memory-proof-2026101899', NULL)`);
	await db.run(sql`INSERT INTO api_keys (id, organization_id, name, key_hash, key_preview, last_used_at)
		VALUES ('key-1', 'org-a', 'k', 'hash-1', 'tdx_', '2026-12-10 08:00:00')`);
	await db.run(sql`INSERT INTO external_agent_principals (id, organization_id, key, display_name, credential_binding_type, credential_binding_id, created_by_type, created_by_id)
		VALUES ('principal-1', 'org-a', 'p1', 'P1', 'api_key', 'key-1', 'user', 'user-1'),
			('principal-2', 'org-a', 'p2', 'P2', 'api_key', 'key-missing', 'user', 'user-1')`);
	await db.run(
		sql`INSERT INTO users (id, email) VALUES ('user-1', 'owner@example.test')`,
	);
	await db.run(sql`INSERT INTO organization_members (id, organization_id, user_id, descope_user_id, email, last_active_at)
		VALUES ('member', 'org-a', 'user-1', 'mapped', 'owner@example.test', NULL),
			('eligible', 'org-a', NULL, 'subject-1', 'invited@example.test', NULL),
			('used', 'org-a', NULL, 'subject-2', 'used@example.test', '2026-11-01')`);
	await db.run(sql`INSERT INTO organization_members (id, organization_id, user_id, descope_user_id, email, role, kind, custom_permissions)
		VALUES ('settings-only', 'org-b', 'user-1', 'subject-3', 'settings@example.test', 'member', 'human', '["settings:manage","os:read"]'),
			('settings-text', 'org-b', NULL, 'subject-7', 'text@example.test', 'viewer', 'tedi', '"[\\"settings:manage\\"]"'),
			('no-settings', 'org-b', NULL, 'subject-8', 'plain@example.test', 'member', 'tedi', '["os:run"]'),
			('settings-admin', 'org-b', NULL, 'subject-4', 'admin@example.test', 'admin', 'tedi', '["settings:manage"]')`);
	await db.run(sql`INSERT INTO tedis (id, organization_id, name, slug, descope_user_id, retired_at)
		VALUES ('tedi-1', 'org-a', 'One', 'one', 'subject-5', NULL), ('tedi-2', 'org-a', 'Two', 'two', 'subject-6', '2026-11-01')`);
	await db.run(sql`INSERT INTO tedi_secrets (id, tedi_id, name, encrypted_value, created_at, updated_at)
		VALUES ('secret-1', 'tedi-1', 'DESCOPE_ACCESS_KEY', 'x', '2026-09-01', '2026-12-25T03:20:01.000Z'),
			('secret-2', 'tedi-1', 'DESCOPE_ACCESS_KEY_ID', 'x', '2026-09-01', '2026-12-25T03:20:01.000Z'),
			('secret-3', 'tedi-2', 'DESCOPE_ACCESS_KEY', 'x', '2026-09-01', '2026-10-25T14:00:00.000Z')`);
	await db.run(sql`UPDATE organizations SET metadata =
		'{"delegatedApprovals":{"leadAgents":{"user-1":"principal-1"}},"decisionLearning":{"targets":["agent:principal-1"]}}'
		WHERE id = 'org-a'`);
	await db.run(sql`INSERT INTO external_agent_principals (id, organization_id, key, display_name, credential_binding_type, credential_binding_id, created_by_type, created_by_id)
		VALUES ('owner-host', 'org-a', 'owner-host', 'Host', 'owner_user', 'user-1', 'user', 'user-1')`);
	await db.run(sql`INSERT INTO external_agent_sessions (id, organization_id, principal_id, external_session_key,
		harness, harness_version, model_provider, model_id, model_version, identity_source, started_at, last_seen_at, metadata)
		VALUES ('old', 'org-a', 'principal-1', 'old-session', 'host', '1', 'test', 'model', '1', 'explicit', '2026-11-01', '2026-11-01', '{}'),
			('another', 'org-a', 'owner-host', 'another-session', 'host', '1', 'test', 'model', '1', 'explicit', '2026-12-01', '2026-12-01', '{"ownerBound":true,"source":"mcp-plugin"}'),
			('new', 'org-a', 'owner-host', 'new-session', 'host', '1', 'test', 'model', '1', 'explicit', '2026-12-01', '2026-12-01', '{"ownerBound":true,"source":"mcp-plugin"}')`);
	await db.run(sql`INSERT INTO cms_sites (id, organization_id, slug, name, canonical_url, template_slug)
		VALUES ('site-1', 'org-a', 'old-site', 'Old', 'https://old.example.test', 'marketing')`);
	await db.run(sql`INSERT INTO tenant_bundles (id, slug, version, r2_prefix, main_module, etag, modules_json, source_revision, is_active, deployed_at)
		VALUES ('b1', 'old-site', 1, 'old-site/v1/', 'entry.mjs', 'e', '[]', NULL, false, '2026-10-01 00:00:00'),
			('b2', 'old-site', 2, 'old-site/v2/', 'entry.mjs', 'e', '["entry.mjs","chunks/BaseMarketing_a.mjs"]', '{}', true, '2026-11-20 00:00:00'),
			('b3', 'gone-site', 1, 'gone-site/v1/', 'entry.mjs', 'e', '[]', NULL, false, '2026-12-20 00:00:00')`);
	await db.run(sql`INSERT INTO docs_sites (id, org_slug, slug, title, description, canonical_url, source_provider, active_build_id)
		VALUES ('docs-1', 'a', 'docs-old', 'Docs', '', 'https://docs.example.test', 'github', 'build-1')`);
	await db.run(sql`INSERT INTO docs_builds (id, site_id, created_at)
		VALUES ('build-1', 'docs-1', '2026-08-24 00:00:00')`);
	return db;
}

const byCheck = (rows: Array<Record<string, unknown>>, prefix: string) =>
	rows.find((row) => String(row.check).startsWith(prefix));

describe("legacy clean-up preflight reports", () => {
	it("counts Work rows per organization on the migrated Postgres schema", async () => {
		const { rows, complete } = await readOrganizationStoreCounts(
			await fixture(),
			{ deadline: Date.now() + 60_000 },
		);
		expect(rows.filter((row) => row.error)).toEqual([]);
		expect(complete).toBe(true);
		expect(byCheck(rows, "external_agent_sessions")).toMatchObject({
			organizationId: "org-a",
			rows: 3,
			open: 3,
		});
	});

	// Each statement is checked-in SQL against the real Postgres schema; a
	// renamed column would otherwise surface only as read_failed in production.
	it("plans and counts every check on the migrated Postgres schema", async () => {
		const db = await fixture();
		await db.run(sql`INSERT INTO tenant_tool_policy_mount_revisions
			(organization_id, root_app_id, mounted_tool_id, policy_id, subject_key, retired_unknown_sequence)
			VALUES ('org-a', 'app', 'tool', 'p', NULL, 1),
				('org-a', 'app', 'tool', 'p', 'a', 1),
				('org-a', 'app', 'tool', 'p', 'b', NULL)`);
		const deadline = Date.now() + 20_000;
		const now = new Date("2026-12-18T12:00:00Z");
		const reports = {
			settings: await readSettingsPolicyPreflight(db, { deadline }),
			columns: await readColumnFixPreflight(db, { deadline }),
			identity: await readIdentityPreflight(db, { deadline, now }),
			memory: await readMemoryPreflight(db, { deadline }),
			cmsDocs: await readCmsDocsPreflight(db, { deadline }),
		};
		for (const report of Object.values(reports)) {
			expect(report.rows.filter((row) => row.error)).toEqual([]);
			expect(report.complete).toBe(true);
		}

		const { settings, columns, identity, memory, cmsDocs } = reports;
		expect(
			byCheck(
				settings.rows,
				"tenant_tool_policy_mount_revisions with subject_key IS NOT NULL",
			),
		).toMatchObject({ fences: 2, withRetiredSequence: 1 });
		expect(
			byCheck(
				settings.rows,
				"tenant_tool_policy_mount_revisions with subject_key IS NULL",
			),
		).toMatchObject({ fences: 1 });
		expect(
			settings.rows.find((row) => row.network === "solana:devnet"),
		).toMatchObject({
			enabledWithEnforcedWindowCap: 1,
			enabledWithEnforcedTransactionCap: 1,
			unparsedTransactionCaps: 0,
		});
		expect(
			byCheck(settings.rows, "short-name mcp_payment_policies with a CAIP-2"),
		).toMatchObject({
			legacyWithTwin: 1,
			maxAmountLegacyStricter: 1,
			maxAmountTwinStricter: 0,
			perTransactionTwinStricter: 1,
		});
		expect(byCheck(settings.rows, "user_configs at revision 0")).toMatchObject({
			rows: 1,
		});
		expect(
			byCheck(columns.rows, "organizations without a boolean features.os"),
		).toMatchObject({ rows: 1, staleFigure: 30 });
		expect(
			byCheck(columns.rows, "learning_improvement_proposals."),
		).toMatchObject({ columnState: "dropped" });
		expect(
			identity.rows.filter((row) =>
				String(row.check).startsWith("tedi access"),
			),
		).toMatchObject([
			{ retired: false, accessKeys: 1, beforeClaim: 0, withoutKeyId: 0 },
			{ retired: true, accessKeys: 1, beforeClaim: 1, withoutKeyId: 1 },
		]);
		expect(byCheck(identity.rows, "members and viewers with")).toMatchObject({
			members: 3,
			storedAsText: 1,
			settingsManage: 2,
			missingOsPermission: 2,
		});
		expect(byCheck(identity.rows, "active api_key principals")).toMatchObject({
			active: 2,
			noKeyRow: 1,
			usedWithin30Days: 1,
		});
		expect(identity.rows.find((row) => row.keyState === "live")).toMatchObject({
			bindings: 1,
			mappedOwner: 1,
			withAuthenticatedCandidate: 1,
			leadAgentsReferences: 1,
			decisionLearningReferences: 1,
		});
		expect(
			identity.rows.find((row) => row.keyState === "missing"),
		).toMatchObject({
			bindings: 1,
			usage: "unknown",
			withAuthenticatedCandidate: 0,
			leadAgentsReferences: 0,
			decisionLearningReferences: 0,
		});
		expect(byCheck(identity.rows, "active human members")).toMatchObject({
			withoutCanonicalUser: 2,
			eligible: 1,
		});
		expect(
			byCheck(memory.rows, "memory_facts matching the orchard"),
		).toMatchObject({ facts: 2, unarchived: 1, unsuffixed: 1, suffixed: 1 });
		expect(cmsDocs.rows).toMatchObject([
			{
				bundles: 3,
				active: 1,
				withoutSourceRevision: 2,
				activeWithoutSourceRevision: 0,
				slugsWithoutSourceRevision: 2,
				ofThoseWithoutASite: 1,
				activeBeforeHotThemeRemoval: 1,
			},
			{ sites: 1, activeBundleNamesRetiredStarter: 1, withoutActiveBundle: 0 },
			{ activeBuilds: 1, beforeEntryPath: 1, withoutBuildRow: 0 },
		]);
	});
});
