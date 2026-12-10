import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { coreTable } from "../core-store/client";
import { organizations } from "../schema/organizations";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import { createDbClient, type DbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import {
	applyRoleTemplate,
	archiveRoleTemplate,
	copyPlatformRoleTemplate,
	createRoleTemplate,
	getRoleTemplateByKey,
	listRoleTemplates,
	restoreRoleTemplate,
	RoleTemplateError,
	updateRoleTemplate,
	upsertRoleTemplateSeed,
	type RoleTemplateSeed,
} from "./role-templates";
import { listObjectives } from "./tedi-objectives";

/**
 * Role Templates (reusable role primitive) — CRUD, seed upsert, and
 * `applyRoleTemplate` provisioning against a REAL in-memory SQLite engine via
 * the production createDbClient path (mirrors projects.test.ts /
 * tedi-objectives.test.ts).
 */

const DDL = `
CREATE TABLE role_templates (
	id TEXT PRIMARY KEY NOT NULL,
	org_id TEXT,
	key TEXT NOT NULL,
	name TEXT NOT NULL,
	description TEXT,
	persona TEXT NOT NULL,
	standing_objectives TEXT NOT NULL DEFAULT '[]',
	tags TEXT NOT NULL DEFAULT '[]',
	capability_profile TEXT NOT NULL DEFAULT 'standard',
	cron_template_names TEXT NOT NULL DEFAULT '[]',
	metadata TEXT NOT NULL DEFAULT '{}',
	created_at TEXT NOT NULL,
	updated_at TEXT,
	archived_at TEXT
);
CREATE UNIQUE INDEX uniq_role_templates_org_key ON role_templates (org_id, key);
-- Full tedis DDL: updateTedi uses .returning() (all columns), so every
-- physical column must exist. Generated from schema/tedis.ts, all permissive.
CREATE TABLE tedis (
	id TEXT PRIMARY KEY NOT NULL,
	organization_id TEXT,
	owner_user_id TEXT,
	owner_team TEXT,
	justification TEXT,
	data_sensitivity TEXT,
	scope TEXT,
	name TEXT,
	slug TEXT,
	display_name TEXT,
	descope_user_id TEXT,
	descope_mcp_resource_id TEXT,
	external_ref TEXT,
	tags TEXT,
	personality TEXT,
	avatar TEXT,
	timezone TEXT,
	language TEXT,
	installed_skills TEXT,
	installed_plugins TEXT,
	retired_at TEXT,
	retired_slug TEXT,
	status TEXT,
	billing_state TEXT,
	worker_name TEXT,
	r2_bucket_name TEXT,
	mcp_capability_profile TEXT NOT NULL DEFAULT 'standard',
	tool_policy TEXT,
	self_improvement_policy TEXT,
	budgets TEXT,
	quiet_hours TEXT,
	governance_override TEXT,
	runtime_profile_id TEXT,
	policy_pack_id TEXT,
	workspace_template_set_id TEXT,
	runtime_overrides TEXT,
	channels TEXT,
	repo_config TEXT,
	runtime_state TEXT,
	last_activity_at TEXT,
	last_heartbeat_at TEXT,
	idle_since TEXT,
	runtime_status TEXT,
	last_seen_at TEXT,
	last_sync_at TEXT,
	last_sync_result TEXT,
	last_backup_handles TEXT,
	placement_id TEXT,
	body_generation_id TEXT,
	body_generation_kind TEXT,
	body_generation_status TEXT,
	body_generation_token_hash TEXT,
	body_generation_token_expires_at TEXT,
	body_generation_external_id TEXT,
	body_generation_heartbeat_at TEXT,
	runtime_kind TEXT,
	isolate_agent_id TEXT,
	created_at TEXT,
	updated_at TEXT
);
CREATE TABLE tedi_objectives (
	id TEXT PRIMARY KEY NOT NULL,
	tedi_id TEXT,
	accountable_owner_type TEXT NOT NULL,
	accountable_owner_id TEXT NOT NULL,
	org_id TEXT NOT NULL,
	purpose_charter_id TEXT,
	title TEXT NOT NULL,
	description TEXT,
	approach TEXT,
	success_criteria TEXT,
	constraints TEXT,
	type TEXT NOT NULL DEFAULT 'standing',
	status TEXT NOT NULL DEFAULT 'active',
	risk_level TEXT NOT NULL DEFAULT 'medium',
	priority INTEGER NOT NULL DEFAULT 0,
	linked_domains TEXT DEFAULT '[]',
	gate_config TEXT DEFAULT '{}',
	budget_config TEXT DEFAULT '{}',
	progress TEXT DEFAULT '{}',
	created_at TEXT NOT NULL,
	updated_at TEXT,
	completed_at TEXT
);
CREATE TABLE organization_purpose_charters (
	id TEXT PRIMARY KEY NOT NULL,
	org_id TEXT NOT NULL,
	version INTEGER NOT NULL,
	status TEXT NOT NULL DEFAULT 'active',
	purpose TEXT NOT NULL,
	principles TEXT NOT NULL DEFAULT '[]',
	strategic_theses TEXT NOT NULL DEFAULT '[]',
	non_goals TEXT NOT NULL DEFAULT '[]',
	evidence_refs TEXT NOT NULL DEFAULT '[]',
	review_cadence_days INTEGER NOT NULL DEFAULT 30,
	revision_reason TEXT NOT NULL,
	created_by_user_id TEXT,
	created_at TEXT NOT NULL,
	activated_at TEXT NOT NULL,
	superseded_at TEXT
);
CREATE TABLE tedi_role_assignments (
	id TEXT PRIMARY KEY NOT NULL,
	organization_id TEXT NOT NULL,
	tedi_id TEXT NOT NULL,
	role_template_id TEXT,
	role_key TEXT NOT NULL,
	role_name TEXT NOT NULL,
	status TEXT NOT NULL,
	career_stage TEXT NOT NULL,
	assigned_at TEXT NOT NULL,
	stage_changed_at TEXT NOT NULL,
	ended_at TEXT,
	revision INTEGER NOT NULL,
	last_decision_id TEXT,
	evidence_snapshot_hash TEXT,
	metadata TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX uniq_tedi_role_assignment_active
	ON tedi_role_assignments (organization_id, tedi_id)
	WHERE status = 'active';
`;

const ORG = "org-1";
const OTHER_ORG = "org-2";
const NOW = "2026-07-18T00:00:00.000Z";

const EXAMPLE_ROLE_SEED: RoleTemplateSeed = {
	key: "cmo",
	name: "Example Marketing Lead",
	description: "Coordinate the fictional Example Co marketing team.",
	persona:
		"Use project guidelines and report results with supporting evidence.",
	standingObjectives: [
		{
			title: "Keep example strategy current",
			approach: "Review the project brief and record agreed changes.",
			successCriteria: "The current brief includes dated supporting evidence.",
			riskLevel: "low",
			gateConfig: {
				autonomyLevel: "supervised",
				gateType: "always",
				graduationCriteria: { consecutiveSuccesses: 3, minComplexity: 2 },
				currentStreak: 0,
				lastGraduatedAt: null,
			},
		},
		{ title: "Prepare example campaign drafts", riskLevel: "medium" },
		{ title: "Review example campaign results", riskLevel: "low" },
	],
	tags: ["marketing", "content", "analytics"],
	capabilityProfile: "standard",
	cronTemplateNames: ["objective-review"],
	metadata: { fixture: true },
};

function fixture(): { db: DbClient; sqlite: DatabaseSync } {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(DDL);
	return { db: createDbClient(createD1Facade(sqlite)), sqlite };
}

function seedTedi(
	sqlite: DatabaseSync,
	id: string,
	orgId = ORG,
	tags: string[] = [],
): void {
	sqlite
		.prepare(
			"INSERT INTO tedis (id, organization_id, tags, mcp_capability_profile) VALUES (?, ?, ?, 'standard')",
		)
		.run(id, orgId, JSON.stringify(tags));
}

function readTedi(sqlite: DatabaseSync, id: string) {
	return sqlite
		.prepare(
			"SELECT personality, tags, mcp_capability_profile FROM tedis WHERE id = ?",
		)
		.get(id) as
		| {
				personality: string | null;
				tags: string | null;
				mcp_capability_profile: string;
		  }
		| undefined;
}

describe("role templates CRUD", () => {
	it("creates, reads by key (org + platform), and lists", async () => {
		const { db } = fixture();
		const platform = await createRoleTemplate(db, {
			orgId: null,
			key: "cmo",
			name: "Chief Marketing Officer",
			persona: "SOUL",
			standingObjectives: [{ title: "Own CMS blog operations" }],
			tags: ["marketing"],
			createdAt: NOW,
		});
		expect(platform.orgId).toBeNull();
		expect(platform.capabilityProfile).toBe("standard");

		await createRoleTemplate(db, {
			orgId: ORG,
			key: "cto",
			name: "Chief Technology Officer",
			persona: "SOUL2",
			createdAt: NOW,
		});

		// Exact-owner lookup distinguishes platform (null) from org rows.
		expect(
			(await getRoleTemplateByKey(db, { key: "cmo", orgId: null }))?.id,
		).toBe(platform.id);
		expect(
			await getRoleTemplateByKey(db, { key: "cmo", orgId: ORG }),
		).toBeUndefined();

		// List returns org rows PLUS platform-wide blueprints.
		const listed = await listRoleTemplates(db, { orgId: ORG });
		expect(listed.data.map((t) => t.key).sort()).toEqual(["cmo", "cto"]);

		// Without an org, only platform templates surface.
		const platformOnly = await listRoleTemplates(db, {});
		expect(platformOnly.data.map((t) => t.key)).toEqual(["cmo"]);
	});

	it("soft-archives and excludes archived from list by default", async () => {
		const { db } = fixture();
		const t = await createRoleTemplate(db, {
			orgId: ORG,
			key: "cmo",
			name: "CMO",
			persona: "SOUL",
			createdAt: NOW,
		});
		await archiveRoleTemplate(db, t.id, NOW);
		expect((await listRoleTemplates(db, { orgId: ORG })).data).toHaveLength(0);
		expect(
			(await listRoleTemplates(db, { orgId: ORG, includeArchived: true })).data,
		).toHaveLength(1);
	});
});

describe("update, archive and restore org role templates", () => {
	it("edits only the passed fields of the owning org's template and keeps the key", async () => {
		const { db } = fixture();
		const t = await createRoleTemplate(db, {
			orgId: ORG,
			key: "cmo",
			name: "CMO",
			persona: "SOUL",
			tags: ["a"],
			createdAt: NOW,
		});
		const updated = await updateRoleTemplate(db, {
			id: t.id,
			orgId: ORG,
			name: "Head of Marketing",
			tags: ["b", "c"],
			capabilityProfile: "content_admin",
			standingObjectives: [{ title: "Run the blog" }],
			updatedAt: "2026-02-01T00:00:00.000Z",
		});
		expect(updated).toMatchObject({
			key: "cmo",
			name: "Head of Marketing",
			persona: "SOUL",
			tags: ["b", "c"],
			capabilityProfile: "content_admin",
			updatedAt: "2026-02-01T00:00:00.000Z",
		});
		expect(updated?.standingObjectives).toEqual([{ title: "Run the blog" }]);
	});

	it("never touches platform or other-org rows", async () => {
		const { db } = fixture();
		const platform = await createRoleTemplate(db, {
			orgId: null,
			key: "cmo",
			name: "CMO",
			persona: "SOUL",
			createdAt: NOW,
		});
		expect(
			await updateRoleTemplate(db, { id: platform.id, orgId: ORG, name: "x" }),
		).toBeUndefined();
		expect(
			await restoreRoleTemplate(db, { id: platform.id, orgId: ORG }),
		).toBeUndefined();
		expect(
			await archiveRoleTemplate(db, platform.id, NOW, ORG),
		).toBeUndefined();
		expect(
			(await getRoleTemplateByKey(db, { key: "cmo", orgId: null }))?.name,
		).toBe("CMO");
	});

	it("archived templates leave apply and return on restore", async () => {
		const { db, sqlite } = fixture();
		seedTedi(sqlite, "tedi-1", ORG);
		const t = await createRoleTemplate(db, {
			orgId: ORG,
			key: "cmo",
			name: "CMO",
			persona: "SOUL",
			createdAt: NOW,
		});
		await archiveRoleTemplate(db, t.id, NOW, ORG);
		await expect(
			applyRoleTemplate(db, {
				tediId: "tedi-1",
				templateKey: "cmo",
				orgId: ORG,
			}),
		).rejects.toMatchObject({ reason: "template_not_found" });
		const restored = await restoreRoleTemplate(db, { id: t.id, orgId: ORG });
		expect(restored?.archivedAt).toBeNull();
		expect((await listRoleTemplates(db, { orgId: ORG })).data).toHaveLength(1);
	});
});

describe("copy platform role template", () => {
	it("copies an exact large platform snapshot without replacing an organization override", async () => {
		const { db } = fixture();
		const source = await createRoleTemplate(db, {
			key: "example",
			name: "Example",
			persona: "x".repeat(22000),
			standingObjectives: [{ title: "Objective", approach: "Approach" }],
			tags: ["sample"],
			metadata: { example: ["one", "two"] },
			createdAt: NOW,
		});
		const copy = await copyPlatformRoleTemplate(db, {
			sourceId: source.id,
			orgId: ORG,
			now: NOW,
		});
		expect(copy).toMatchObject({
			orgId: ORG,
			key: source.key,
			name: source.name,
			persona: source.persona,
			standingObjectives: source.standingObjectives,
			tags: source.tags,
			metadata: source.metadata,
			capabilityProfile: source.capabilityProfile,
			cronTemplateNames: source.cronTemplateNames,
		});
		expect(
			await copyPlatformRoleTemplate(db, {
				sourceId: source.id,
				orgId: ORG,
				now: NOW,
			}),
		).toBeUndefined();
		expect(
			await getRoleTemplateByKey(db, { key: source.key, orgId: ORG }),
		).toEqual(copy);
		expect(
			await getRoleTemplateByKey(db, { key: source.key, orgId: null }),
		).toEqual(source);
	});

	it("does not copy archived or organization-owned templates", async () => {
		const { db } = fixture();
		const source = await createRoleTemplate(db, {
			key: "example",
			name: "Example",
			persona: "test",
			orgId: OTHER_ORG,
		});
		expect(
			await copyPlatformRoleTemplate(db, { sourceId: source.id, orgId: ORG }),
		).toBeUndefined();
		const platform = await createRoleTemplate(db, {
			key: "archived",
			name: "Archived",
			persona: "test",
		});
		await archiveRoleTemplate(db, platform.id, NOW);
		expect(
			await copyPlatformRoleTemplate(db, { sourceId: platform.id, orgId: ORG }),
		).toBeUndefined();
	});

	it("preserves an archived organization override", async () => {
		const { db } = fixture();
		const platform = await createRoleTemplate(db, {
			key: "example",
			name: "Platform",
			persona: "platform",
		});
		const override = await createRoleTemplate(db, {
			orgId: ORG,
			key: "example",
			name: "Organization",
			persona: "organization",
		});
		const archived = await archiveRoleTemplate(db, override.id, NOW);
		expect(
			await copyPlatformRoleTemplate(db, { sourceId: platform.id, orgId: ORG }),
		).toBeUndefined();
		expect(
			await getRoleTemplateByKey(db, { key: "example", orgId: ORG }),
		).toEqual(archived);
	});
});

describe("seed upsert", () => {
	it("inserts then updates a supplied seed idempotently (no duplicate row)", async () => {
		const { db } = fixture();
		const first = await upsertRoleTemplateSeed(db, EXAMPLE_ROLE_SEED);
		expect(first.orgId).toBeNull();
		expect(first.key).toBe("cmo");
		expect(first.standingObjectives).toHaveLength(3);
		expect(first.tags).toEqual(EXAMPLE_ROLE_SEED.tags);
		expect(first.capabilityProfile).toBe("standard");
		expect(first.cronTemplateNames).toEqual(["objective-review"]);
		expect(first.persona).toBe(EXAMPLE_ROLE_SEED.persona);
		expect(first.metadata).toEqual({ fixture: true });

		const second = await upsertRoleTemplateSeed(db, EXAMPLE_ROLE_SEED);
		expect(second.id).toBe(first.id);
		const all = await listRoleTemplates(db, {});
		expect(all.data).toHaveLength(1);
	});
});

describe("applyRoleTemplate", () => {
	it("sets persona + tags + profile and seeds the standing objectives", async () => {
		const { db, sqlite } = fixture();
		seedTedi(sqlite, "tedi-1", ORG, ["existing"]);
		await createRoleTemplate(db, {
			orgId: null,
			key: "cmo",
			name: "CMO",
			persona: "MARKETING SOUL",
			standingObjectives: [
				{ title: "Own CMS blog operations", riskLevel: "medium" },
				{ title: "Weekly marketing analytics review", riskLevel: "low" },
				{ title: "Self-improve marketing capability", riskLevel: "low" },
			],
			tags: ["marketing", "cms", "analytics"],
			capabilityProfile: "standard",
			createdAt: NOW,
		});

		const summary = await applyRoleTemplate(db, {
			tediId: "tedi-1",
			templateKey: "cmo",
			orgId: ORG,
		});

		expect(summary.personaSet).toBe(true);
		expect(summary.requestedCapabilityProfile).toBe("standard");
		expect(summary.capabilityProfileChange).toBe(
			"not_applied_role_does_not_grant_authority",
		);
		expect(summary.careerStage).toBe("shadow");
		expect(summary.tagsAdded).toEqual(["marketing", "cms", "analytics"]);
		expect(summary.objectivesCreated).toHaveLength(3);
		expect(summary.objectivesUpdated).toHaveLength(0);
		expect(summary.objectivesSkipped).toHaveLength(0);
		expect(summary.assignmentReconcile).toBe(
			"not_run_setting_tags_is_the_trigger",
		);

		const tedi = readTedi(sqlite, "tedi-1");
		expect(tedi?.personality).toBe("MARKETING SOUL");
		// Existing tag preserved, template tags unioned on.
		expect(JSON.parse(tedi?.tags ?? "[]")).toEqual([
			"existing",
			"marketing",
			"cms",
			"analytics",
		]);

		const objectives = await listObjectives(db, {
			tediId: "tedi-1",
			type: "standing",
			status: "active",
			limit: 100,
			offset: 0,
		});
		expect(objectives.data).toHaveLength(3);
		// Reused the mission-os first_n standing gate default.
		expect(objectives.data[0]?.gateConfig).toMatchObject({
			gateType: "always",
			autonomyLevel: "supervised",
		});
	});

	it("is idempotent — re-apply does not duplicate objectives or tags", async () => {
		const { db, sqlite } = fixture();
		seedTedi(sqlite, "tedi-1", ORG);
		await upsertRoleTemplateSeed(db, EXAMPLE_ROLE_SEED);

		const first = await applyRoleTemplate(db, {
			tediId: "tedi-1",
			templateKey: "cmo",
			orgId: ORG,
		});
		expect(first.objectivesCreated).toHaveLength(3);

		const second = await applyRoleTemplate(db, {
			tediId: "tedi-1",
			templateKey: "cmo",
			orgId: ORG,
		});
		expect(second.objectivesCreated).toHaveLength(0);
		expect(second.objectivesUpdated).toHaveLength(0);
		expect(second.objectivesSkipped).toHaveLength(3);
		expect(second.tagsAdded).toHaveLength(0);

		const objectives = await listObjectives(db, {
			tediId: "tedi-1",
			type: "standing",
			status: "active",
			limit: 100,
			offset: 0,
		});
		expect(objectives.data).toHaveLength(3);
	});

	it("rejects a different active role before changing persona, tags, or objectives", async () => {
		const { db, sqlite } = fixture();
		seedTedi(sqlite, "tedi-1", ORG, ["existing"]);
		await createRoleTemplate(db, {
			orgId: null,
			key: "cmo",
			name: "CMO",
			persona: "MARKETING SOUL",
			standingObjectives: [{ title: "Own marketing" }],
			tags: ["marketing"],
			createdAt: NOW,
		});
		await createRoleTemplate(db, {
			orgId: null,
			key: "cto",
			name: "CTO",
			persona: "TECHNOLOGY SOUL",
			standingObjectives: [{ title: "Own technology" }],
			tags: ["technology"],
			createdAt: NOW,
		});

		await applyRoleTemplate(db, {
			tediId: "tedi-1",
			templateKey: "cmo",
			orgId: ORG,
		});
		const before = readTedi(sqlite, "tedi-1");
		const objectivesBefore = sqlite
			.prepare(
				"SELECT title FROM tedi_objectives WHERE tedi_id = ? ORDER BY title",
			)
			.all("tedi-1");

		await expect(
			applyRoleTemplate(db, {
				tediId: "tedi-1",
				templateKey: "cto",
				orgId: ORG,
			}),
		).rejects.toMatchObject({
			name: "EarnedDelegationError",
			reason: "invalid_transition",
		});

		expect(readTedi(sqlite, "tedi-1")).toEqual(before);
		expect(
			sqlite
				.prepare(
					"SELECT title FROM tedi_objectives WHERE tedi_id = ? ORDER BY title",
				)
				.all("tedi-1"),
		).toEqual(objectivesBefore);
	});

	it("reconciles stale objective content and autonomy policy on re-apply", async () => {
		const { db, sqlite } = fixture();
		seedTedi(sqlite, "tedi-1", ORG);
		await upsertRoleTemplateSeed(db, EXAMPLE_ROLE_SEED);
		await applyRoleTemplate(db, {
			tediId: "tedi-1",
			templateKey: "cmo",
			orgId: ORG,
		});
		sqlite
			.prepare(
				`UPDATE tedi_objectives
				 SET approach = 'stale', gate_config = '{"autonomyLevel":"supervised"}'
				 WHERE title = 'Keep example strategy current'`,
			)
			.run();

		const summary = await applyRoleTemplate(db, {
			tediId: "tedi-1",
			templateKey: "cmo",
			orgId: ORG,
		});
		expect(summary.objectivesUpdated).toEqual([
			"Keep example strategy current",
		]);
		const objective = (
			await listObjectives(db, {
				tediId: "tedi-1",
				type: "standing",
				status: "active",
				limit: 100,
				offset: 0,
			})
		).data.find((item) => item.title === "Keep example strategy current");
		expect(objective?.approach).not.toBe("stale");
		expect(objective?.gateConfig).toMatchObject({
			autonomyLevel: "supervised",
			gateType: "always",
		});
	});

	it("rejects a missing template", async () => {
		const { db, sqlite } = fixture();
		seedTedi(sqlite, "tedi-1", ORG);
		await expect(
			applyRoleTemplate(db, {
				tediId: "tedi-1",
				templateKey: "nope",
				orgId: ORG,
			}),
		).rejects.toMatchObject({
			name: "RoleTemplateError",
			reason: "template_not_found",
		});
	});

	it("enforces the cross-org guard on the target tedi", async () => {
		const { db, sqlite } = fixture();
		seedTedi(sqlite, "tedi-other", OTHER_ORG);
		await upsertRoleTemplateSeed(db, EXAMPLE_ROLE_SEED);
		await expect(
			applyRoleTemplate(db, {
				tediId: "tedi-other",
				templateKey: "cmo",
				orgId: ORG,
			}),
		).rejects.toBeInstanceOf(RoleTemplateError);
		await expect(
			applyRoleTemplate(db, {
				tediId: "tedi-other",
				templateKey: "cmo",
				orgId: ORG,
			}),
		).rejects.toMatchObject({ reason: "tedi_out_of_scope" });
	});

	it("does not apply an org-scoped template from another org", async () => {
		const { db, sqlite } = fixture();
		seedTedi(sqlite, "tedi-1", ORG);
		// Template belongs to OTHER_ORG only — invisible to ORG.
		await createRoleTemplate(db, {
			orgId: OTHER_ORG,
			key: "secret",
			name: "Secret",
			persona: "SOUL",
			createdAt: NOW,
		});
		await expect(
			applyRoleTemplate(db, {
				tediId: "tedi-1",
				templateKey: "secret",
				orgId: ORG,
			}),
		).rejects.toMatchObject({ reason: "template_not_found" });
	});
});

for (const store of ["d1", "postgres"] as const) {
	describe(`role template persistence (${store})`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				db = createDbClient(createD1Facade(sqlite));
				close = () => sqlite.close();
			} else {
				const fixture = await createPGliteFacade();
				db = fixture.db;
				close = fixture.close;
				for (const migration of readMigrationFiles({
					migrationsFolder: fileURLToPath(
						new URL("../../drizzle-pg", import.meta.url),
					),
				}))
					for (const ddl of migration.sql) await fixture.engine.exec(ddl);
			}
			await db.insert(coreTable(db, organizations)).values([
				{ id: ORG, name: "Example", slug: "example" },
				{ id: OTHER_ORG, name: "Other", slug: "other" },
			]);
		}, 30_000);
		afterAll(async () => {
			await close?.();
		});

		it("copies one platform snapshot, preserves tenant overrides and revives a seed", async () => {
			const source = await upsertRoleTemplateSeed(db, EXAMPLE_ROLE_SEED, {
				now: NOW,
			});
			const copy = await copyPlatformRoleTemplate(db, {
				sourceId: source.id,
				orgId: ORG,
				now: NOW,
			});
			expect(copy).toMatchObject({
				orgId: ORG,
				standingObjectives: source.standingObjectives,
				tags: source.tags,
				metadata: source.metadata,
			});
			expect(
				await getRoleTemplateByKey(db, { key: source.key, orgId: OTHER_ORG }),
			).toBeUndefined();
			expect(
				await copyPlatformRoleTemplate(db, {
					sourceId: copy!.id,
					orgId: OTHER_ORG,
				}),
			).toBeUndefined();
			await archiveRoleTemplate(db, copy!.id, NOW);
			expect(
				await copyPlatformRoleTemplate(db, { sourceId: source.id, orgId: ORG }),
			).toBeUndefined();
			const listed = await listRoleTemplates(db, { orgId: ORG, limit: 1 });
			expect(listed).toMatchObject({ total: 1, data: [{ id: source.id }] });
			expect(
				(
					await listRoleTemplates(db, {
						orgId: ORG,
						includeArchived: true,
						limit: 1,
						offset: 1,
					})
				).total,
			).toBe(2);
			const revived = await upsertRoleTemplateSeed(
				db,
				{ ...EXAMPLE_ROLE_SEED, metadata: { revision: 2 } },
				{ orgId: ORG, now: NOW },
			);
			expect(revived).toMatchObject({
				id: copy!.id,
				archivedAt: null,
				metadata: { revision: 2 },
			});
			expect(
				(await listRoleTemplates(db, { orgId: OTHER_ORG })).data.map(
					(row) => row.id,
				),
			).toEqual([source.id]);
		});
	});
}
