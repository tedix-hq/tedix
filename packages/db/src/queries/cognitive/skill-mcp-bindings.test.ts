import type { McpConfig } from "@tedix/api-contract/schemas/app-mcp-config";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient } from "../../client";
import { apps } from "../../schema/apps";
import { skillEntries } from "../../schema/cognitive";
import { policyPacks } from "../../schema/control-plane";
import { providerInstallations } from "../../schema/provider-installations";
import { appTools } from "../../schema/tools";
import { createD1Facade } from "../../test/d1-facade";
import { schemaDdl } from "../../test/schema-ddl";
import { createSkillEntry, updateSkillEntry } from "./skill-crud";
import { skillMcpProxyIncludesSource } from "./skill-mcp-proxy-sources";
import {
	recordMissingSkillMcpAppBindings,
	repairSkillMcpAppBindings,
	resolveSkillMcpNamespaceSlugs,
} from "./skill-mcp-runtime-bindings";
import { validateSkillInput } from "./skill-validation";

/**
 * A skill names apps by namespace; an app slug may be renamed. These tests run
 * the production query path on in-memory SQLite through the D1 facade, which
 * rejects `BEGIN` and duplicate output column names.
 */

const ACME_ORG = "20000000-0000-4000-8000-000000000001";
const OTHER_ORG = "20000000-0000-4000-8000-000000000002";
const PLATFORM_ORG = "20000000-0000-4000-8000-000000000003";

function realDb() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF");
	sqlite.exec(
		schemaDdl(apps, skillEntries, appTools, providerInstallations, policyPacks),
	);
	sqlite
		.prepare(
			"INSERT INTO policy_packs (id,name,slug,scope,target,status,version,published_at,published_by,definition) VALUES ('trust', 'Trust', 'installation-trust', 'system', 'shared', 'active', 1, '2026-01-01T00:00:00.000Z', 'operator', ?)",
		)
		.run(
			JSON.stringify({
				installationTrust: {
					version: 1,
					aggregate: {
						sharedSourceOrganizationIds: [PLATFORM_ORG],
						aggregateHostOrganizationIds: [PLATFORM_ORG],
					},
				},
			}),
		);
	onTestFinished(() => sqlite.close());
	return { db: createDbClient(createD1Facade(sqlite)), sqlite };
}

function insertApp(
	sqlite: DatabaseSync,
	id: string,
	slug: string,
	{
		organizationId = ACME_ORG,
		visibility = "private",
		metadata,
	}: Partial<
		Pick<typeof apps.$inferInsert, "organizationId" | "visibility" | "metadata">
	> = {},
) {
	sqlite
		.prepare(
			"INSERT INTO apps (id, organization_id, name, slug, visibility, metadata) VALUES (?, ?, ?, ?, ?, ?)",
		)
		.run(
			id,
			organizationId,
			slug,
			slug,
			visibility,
			JSON.stringify(metadata ?? {}),
		);
}

function renameApp(sqlite: DatabaseSync, id: string, slug: string) {
	sqlite.prepare("UPDATE apps SET slug = ? WHERE id = ?").run(slug, id);
}

function bindingsOf(sqlite: DatabaseSync, id: string) {
	const row = sqlite
		.prepare("SELECT mcp_app_bindings FROM skill_entries WHERE id = ?")
		.get(id) as { mcp_app_bindings: string | null } | undefined;
	return row?.mcp_app_bindings ? JSON.parse(row.mcp_app_bindings) : null;
}

function seedBindings(
	sqlite: DatabaseSync,
	id: string,
	bindings: Record<string, string>,
) {
	sqlite
		.prepare("UPDATE skill_entries SET mcp_app_bindings = ? WHERE id = ?")
		.run(JSON.stringify(bindings), id);
}

function skillBody(mcp: Record<string, string[]>): string {
	const lines = Object.entries(mcp).map(
		([namespace, methods]) => `    ${namespace}: [${methods.join(", ")}]`,
	);
	return [
		"---",
		"name: mail-digest",
		"capabilities:",
		"  mcp:",
		...lines,
		"---",
		"Send the digest.",
	].join("\n");
}

async function recordSkill(
	db: ReturnType<typeof realDb>["db"],
	mcp: Record<string, string[]>,
	organizationId = ACME_ORG,
) {
	return createSkillEntry(db, {
		id: crypto.randomUUID(),
		organizationId,
		title: "Mail digest",
		content: skillBody(mcp),
	});
}

describe("skill MCP app bindings", () => {
	it("preserves a renamed app binding across dispatch and content updates", async () => {
		const { db, sqlite } = realDb();
		insertApp(sqlite, "app-mail", "acme-mail-2");
		insertApp(sqlite, "app-crm", "crm");
		const skill = await recordSkill(db, { acme_mail_2: ["send_email"] });

		renameApp(sqlite, "app-mail", "acme-mail");
		const { namespaceToSlug } = await resolveSkillMcpNamespaceSlugs(db, {
			organizationId: ACME_ORG,
			skillId: skill.id,
			namespaces: ["acme_mail_2"],
		});
		expect(namespaceToSlug).toEqual({ acme_mail_2: "acme-mail" });

		await updateSkillEntry(db, skill.id, {
			content: skillBody({
				acme_mail_2: ["send_email", "list_emails"],
				crm: ["list_contacts"],
			}),
		});
		expect(bindingsOf(sqlite, skill.id)).toEqual({
			acme_mail_2: "app-mail",
			crm: "app-crm",
		});

		await updateSkillEntry(db, skill.id, {
			content: skillBody({ crm: ["list_contacts"] }),
		});
		expect(bindingsOf(sqlite, skill.id)).toEqual({ crm: "app-crm" });
	});

	it("keeps same-named tenant apps from claiming reserved namespaces", async () => {
		const { db, sqlite } = realDb();
		insertApp(sqlite, "app-home", "home");
		insertApp(sqlite, "app-os", "os");
		insertApp(sqlite, "app-tedix", "tedix", {
			organizationId: PLATFORM_ORG,
			visibility: "public",
		});
		const skill = await recordSkill(db, {
			home: ["ask"],
			os: ["list_os_outputs"],
		});
		expect(bindingsOf(sqlite, skill.id)).toBeNull();
		await expect(
			resolveSkillMcpNamespaceSlugs(db, {
				organizationId: ACME_ORG,
				skillId: skill.id,
				namespaces: ["home", "os"],
			}),
		).resolves.toEqual({
			namespaceToSlug: { os: "tedix" },
			backfill: {},
			repair: {},
		});
	});

	it("does not bind another organization's private app, and ignores a forged binding to one", async () => {
		const { db, sqlite } = realDb();
		insertApp(sqlite, "app-foreign", "other-ledger", {
			organizationId: OTHER_ORG,
		});
		insertApp(sqlite, "app-catalog", "mailer", {
			organizationId: PLATFORM_ORG,
			visibility: "public",
		});
		const skill = await recordSkill(db, {
			other_ledger: ["list_entries"],
			mailer: ["send_email"],
		});
		expect(bindingsOf(sqlite, skill.id)).toEqual({ mailer: "app-catalog" });

		seedBindings(sqlite, skill.id, { ledger: "app-foreign" });
		const { namespaceToSlug } = await resolveSkillMcpNamespaceSlugs(db, {
			organizationId: ACME_ORG,
			skillId: skill.id,
			namespaces: ["ledger"],
		});
		expect(namespaceToSlug).toEqual({});
	});

	it("skips a foreign private exact match when binding and dispatching a namespace", async () => {
		const { db, sqlite } = realDb();
		const capabilities = { linear: ["list_issues"] };
		const unbound = await recordSkill(db, capabilities);
		insertApp(sqlite, "foreign-linear", "linear", {
			organizationId: OTHER_ORG,
		});
		insertApp(sqlite, "org-linear", "linear-tedix");
		insertApp(sqlite, "foreign-install", "linear-tedix", {
			organizationId: OTHER_ORG,
		});

		const fresh = await recordSkill(db, capabilities);
		const resolved = await resolveSkillMcpNamespaceSlugs(db, {
			organizationId: ACME_ORG,
			skillId: unbound.id,
			namespaces: ["linear"],
		});
		expect({
			bindings: bindingsOf(sqlite, fresh.id),
			...resolved,
		}).toEqual({
			bindings: { linear: "org-linear" },
			namespaceToSlug: { linear: "linear-tedix" },
			backfill: { linear: "org-linear" },
			repair: {},
		});
	});

	it("does not read another organization's skill bindings", async () => {
		const { db, sqlite } = realDb();
		// The app is public so only the skill's tenant scope can block this lookup.
		insertApp(sqlite, "app-mail", "other-mail-2", {
			organizationId: OTHER_ORG,
			visibility: "public",
		});
		const skill = await recordSkill(
			db,
			{ other_mail_2: ["send_email"] },
			OTHER_ORG,
		);
		renameApp(sqlite, "app-mail", "other-mail");
		const { namespaceToSlug } = await resolveSkillMcpNamespaceSlugs(db, {
			organizationId: ACME_ORG,
			skillId: skill.id,
			namespaces: ["other_mail_2"],
		});
		expect(namespaceToSlug).toEqual({});
	});

	it("backfills missing bindings without overwriting existing keys", async () => {
		const { db, sqlite } = realDb();
		insertApp(sqlite, "app-mail", "acme-mail-2");
		insertApp(sqlite, "app-crm", "crm");
		const skill = await recordSkill(db, {
			acme_mail_2: ["send_email"],
			crm: ["list_contacts"],
		});
		seedBindings(sqlite, skill.id, { crm: "app-crm" });

		const target = { organizationId: ACME_ORG, skillId: skill.id };
		const { backfill } = await resolveSkillMcpNamespaceSlugs(db, {
			...target,
			namespaces: ["acme_mail_2", "crm"],
		});
		expect(backfill).not.toHaveProperty("crm");
		await recordMissingSkillMcpAppBindings(db, {
			...target,
			bindings: { ...backfill, crm: "app-other" },
		});
		expect(bindingsOf(sqlite, skill.id)).toEqual({
			acme_mail_2: "app-mail",
			crm: "app-crm",
		});
	});

	it("falls back to slug matching when a bound app was deleted", async () => {
		const { db, sqlite } = realDb();
		insertApp(sqlite, "app-mail", "acme-mail");
		const skill = await recordSkill(db, { acme_mail: ["send_email"] });
		sqlite.prepare("DELETE FROM apps WHERE id = ?").run("app-mail");
		insertApp(sqlite, "app-mail-new", "acme-mail");
		const { namespaceToSlug, repair } = await resolveSkillMcpNamespaceSlugs(
			db,
			{
				organizationId: ACME_ORG,
				skillId: skill.id,
				namespaces: ["acme_mail"],
			},
		);
		expect(namespaceToSlug).toEqual({ acme_mail: "acme-mail" });
		expect(repair).toEqual({ acme_mail: "app-mail-new" });
	});
});

describe("skill MCP bindings follow the organization gateway", () => {
	it("binds new skills to the gateway install and repairs stale bindings", async () => {
		const { db, sqlite } = realDb();
		insertApp(sqlite, "app-base", "codehost");
		const capabilities = { codehost: ["get_commit"] };
		const existing = await recordSkill(db, capabilities);

		insertApp(sqlite, "app-install", "codehost-tedix", {
			metadata: {
				mcpConfig: { aggregateApps: [{ slug: "codehost", appId: "app-base" }] },
			},
		});
		insertApp(sqlite, "app-gateway", "acme-unified", {
			metadata: {
				mcpConfig: {
					codeMode: true,
					authMode: "authenticated",
					aggregateApps: [{ slug: "codehost-tedix", appId: "app-install" }],
				},
			},
		});
		const fresh = await recordSkill(db, capabilities);
		expect(bindingsOf(sqlite, fresh.id)).toEqual({ codehost: "app-install" });

		const target = { organizationId: ACME_ORG, skillId: existing.id };
		const { namespaceToSlug, repair } = await resolveSkillMcpNamespaceSlugs(
			db,
			{
				...target,
				namespaces: ["codehost"],
			},
		);
		expect(namespaceToSlug).toEqual({ codehost: "codehost-tedix" });
		await repairSkillMcpAppBindings(db, { ...target, bindings: repair });
		expect(bindingsOf(sqlite, existing.id)).toEqual({
			codehost: "app-install",
		});
	});
});

describe("validateSkillInput with app bindings", () => {
	it("warns about an upstream app until it has a tool row", async () => {
		const { db, sqlite } = realDb();
		const appId = "app-mailer";
		insertApp(sqlite, appId, "mailer", {
			metadata: { mcpConfig: { upstreamMcpUrl: "https://mailer.example/mcp" } },
		});
		const skill = { title: "Mail digest", content: "Send the digest." };
		const warningCode = "APP_STALE_UPSTREAM_NO_TOOLS";

		const before = await validateSkillInput(db, skill, appId);
		expect(before.warnings.map((warning) => warning.code)).toContain(
			warningCode,
		);

		await db.insert(appTools).values({
			id: "tool-list-emails",
			appId,
			toolTypeId: "rpc",
			toolId: "list_emails",
			title: "List emails",
		});

		const after = await validateSkillInput(db, skill, appId);
		expect(after.warnings.map((warning) => warning.code)).not.toContain(
			warningCode,
		);
	});

	it.each([
		{ owner: ACME_ORG, warns: false },
		{ owner: OTHER_ORG, warns: true },
	])(
		"warns about an old namespace only if the bound private app is out of scope ($warns)",
		async ({ owner, warns }) => {
			const { db, sqlite } = realDb();
			insertApp(sqlite, "app-mailer", "mailer-renamed", {
				organizationId: owner,
			});
			const result = await validateSkillInput(db, {
				title: "Mail digest",
				content: skillBody({ mailer: ["list_emails"] }),
				mcpAppBindings: { mailer: "app-mailer" },
				organizationId: ACME_ORG,
			});
			expect(
				result.warnings.some(
					(warning) => warning.code === "SKILL_CAPABILITY_UNKNOWN_NAMESPACE",
				),
			).toBe(warns);
		},
	);
});

describe("skill MCP aggregate source authorization", () => {
	function proxyWithLink(
		link: NonNullable<McpConfig["aggregateApps"]>[number],
	) {
		const { db, sqlite } = realDb();
		insertApp(sqlite, "proxy", "acme-source", {
			metadata: { mcpConfig: { aggregateApps: [link] } },
		});
		const includesSource = (organizationId = ACME_ORG) =>
			skillMcpProxyIncludesSource(db, {
				organizationId,
				appSlug: "acme-source",
				sourceAppSlug: "source",
			});
		return { sqlite, includesSource };
	}

	it("follows renamed sources only through an authorized proxy and source", async () => {
		const { sqlite, includesSource } = proxyWithLink({
			appId: "provider",
			slug: "old-source",
		});
		insertApp(sqlite, "provider", "source", { organizationId: PLATFORM_ORG });
		expect(await includesSource()).toBe(true);
		expect(await includesSource(OTHER_ORG)).toBe(false);

		// The same private app is no longer trusted after moving to another tenant.
		sqlite
			.prepare("UPDATE apps SET organization_id=? WHERE id=?")
			.run(OTHER_ORG, "provider");
		expect(await includesSource()).toBe(false);

		sqlite
			.prepare("UPDATE apps SET visibility='public' WHERE id=?")
			.run("provider");
		expect(await includesSource()).toBe(true);

		sqlite
			.prepare(
				"UPDATE apps SET organization_id=?, visibility='disabled' WHERE id=?",
			)
			.run(PLATFORM_ORG, "provider");
		expect(await includesSource()).toBe(false);
	});

	it.each([
		{ name: "tool allowlist", appId: "provider", toolIds: ["read_one"] },
		{
			name: "endpoint allowlist",
			appId: "provider",
			endpointPrefixes: ["safe/"],
		},
		{ name: "read-only mount", appId: "provider", readOnly: true },
		{ name: "stale ID with matching slug", appId: "missing" },
	])(
		"does not grant whole-app access through a $name",
		async ({ name: _name, ...link }) => {
			const { sqlite, includesSource } = proxyWithLink({
				slug: "source",
				...link,
			});
			insertApp(sqlite, "provider", "source", {
				organizationId: OTHER_ORG,
				visibility: "public",
			});
			expect(await includesSource()).toBe(false);
		},
	);
});
