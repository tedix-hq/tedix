import { sql } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPGlite } from "../test/pglite-facade";
import {
	readColumnFixPreflight,
	readIdentityPreflight,
	readMemoryPreflight,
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
	return db;
}

const byCheck = (rows: Array<Record<string, unknown>>, prefix: string) =>
	rows.find((row) => String(row.check).startsWith(prefix));

describe("legacy clean-up preflight reports", () => {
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
		};
		for (const report of Object.values(reports)) {
			expect(report.rows.filter((row) => row.error)).toEqual([]);
			expect(report.complete).toBe(true);
		}

		const { settings, columns, identity, memory } = reports;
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
		expect(byCheck(identity.rows, "active api_key principals")).toMatchObject({
			active: 2,
			noKeyRow: 1,
			usedWithin30Days: 1,
		});
		expect(
			byCheck(memory.rows, "memory_facts matching the orchard"),
		).toMatchObject({ facts: 2, unarchived: 1, unsuffixed: 1, suffixed: 1 });
	});
});
