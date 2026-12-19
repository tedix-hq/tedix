import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { organizations } from "../schema/organizations";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import { tedis } from "../schema/tedis";
import { createDbClient, type DbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import { applyRoleTemplate } from "./role-templates/apply";
import {
	archiveRoleTemplate,
	copyPlatformRoleTemplate,
	createRoleTemplate,
	getRoleTemplateByIdForOrganization,
	getRoleTemplateByKey,
	listRoleTemplates,
	restoreRoleTemplate,
	updateRoleTemplate,
} from "./role-templates/crud";
import type { CreateRoleTemplateParams } from "./role-templates/types";
import { listObjectives } from "./tedi-objectives";

const ORG = "org-1";
const OTHER_ORG = "org-2";
const NOW = "2026-07-18T00:00:00.000Z";

const EXAMPLE_ROLE_TEMPLATE: CreateRoleTemplateParams = {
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

function seedOrganizations(db: DbClient) {
	return db.insert(coreTable(db, organizations)).values([
		{ id: ORG, name: "Example", slug: "example" },
		{ id: OTHER_ORG, name: "Other", slug: "other" },
	]);
}

async function fixture() {
	const sqlite = createMigratedSqlite();
	const db = createDbClient(createD1Facade(sqlite));
	await seedOrganizations(db);
	return { db, sqlite };
}

function seedTedi(
	db: DbClient,
	id: string,
	orgId: string,
	tags: string[] = [],
) {
	return db
		.insert(tedis)
		.values({ id, organizationId: orgId, name: id, slug: id, tags });
}

function template(
	db: DbClient,
	overrides: Partial<CreateRoleTemplateParams> = {},
) {
	return createRoleTemplate(db, {
		key: "cmo",
		name: "CMO",
		persona: "SOUL",
		createdAt: NOW,
		...overrides,
	});
}

function apply(db: DbClient, templateKey = "cmo", tediId = "tedi-1") {
	return applyRoleTemplate(db, { tediId, templateKey, orgId: ORG });
}

async function standingObjectives(db: DbClient) {
	const { data } = await listObjectives(db, {
		tediId: "tedi-1",
		type: "standing",
		status: "active",
		limit: 100,
		offset: 0,
	});
	return data;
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
		const { db } = await fixture();
		const platform = await template(db, {
			orgId: null,
			name: "Chief Marketing Officer",
			standingObjectives: [{ title: "Own CMS blog operations" }],
			tags: ["marketing"],
		});
		expect(platform.orgId).toBeNull();
		expect(platform.capabilityProfile).toBe("standard");

		await template(db, {
			orgId: ORG,
			key: "cto",
			name: "Chief Technology Officer",
			persona: "SOUL2",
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
});

describe("update, archive and restore org role templates", () => {
	it("edits only the passed fields of the owning org's template and keeps the key", async () => {
		const { db } = await fixture();
		const t = await template(db, {
			orgId: ORG,
			tags: ["a"],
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
		const { db } = await fixture();
		const platform = await template(db, {
			orgId: null,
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

	it("reads by id only among the org's own and platform templates", async () => {
		const { db } = await fixture();
		const own = await template(db, {
			orgId: ORG,
		});
		const foreign = await template(db, {
			orgId: OTHER_ORG,
			key: "cfo",
			name: "CFO",
		});
		const platform = await template(db, {
			orgId: null,
			key: "coo",
			name: "COO",
		});
		expect(
			(await getRoleTemplateByIdForOrganization(db, own.id, ORG))?.id,
		).toBe(own.id);
		expect(
			(await getRoleTemplateByIdForOrganization(db, platform.id, ORG))?.id,
		).toBe(platform.id);
		expect(
			await getRoleTemplateByIdForOrganization(db, foreign.id, ORG),
		).toBeUndefined();
	});

	it("archived templates leave apply and return on restore", async () => {
		const { db } = await fixture();
		await seedTedi(db, "tedi-1", ORG);
		const t = await template(db, {
			orgId: ORG,
		});
		await archiveRoleTemplate(db, t.id, NOW, ORG);
		await expect(apply(db)).rejects.toMatchObject({
			name: "RoleTemplateError",
			reason: "template_not_found",
		});
		const restored = await restoreRoleTemplate(db, { id: t.id, orgId: ORG });
		expect(restored?.archivedAt).toBeNull();
		expect((await listRoleTemplates(db, { orgId: ORG })).data).toHaveLength(1);
	});
});

describe("copy platform role template", () => {
	it("copies an exact large platform snapshot without replacing an organization override", async () => {
		const { db } = await fixture();
		const source = await template(db, {
			key: "example",
			name: "Example",
			persona: "x".repeat(22000),
			standingObjectives: [{ title: "Objective", approach: "Approach" }],
			tags: ["sample"],
			metadata: { example: ["one", "two"] },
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
		const { db } = await fixture();
		const source = await template(db, {
			key: "example",
			name: "Example",
			persona: "test",
			orgId: OTHER_ORG,
		});
		expect(
			await copyPlatformRoleTemplate(db, { sourceId: source.id, orgId: ORG }),
		).toBeUndefined();
		const platform = await template(db, {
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
		const { db } = await fixture();
		const platform = await template(db, {
			key: "example",
			name: "Platform",
			persona: "platform",
		});
		const override = await template(db, {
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

describe("applyRoleTemplate", () => {
	it("sets persona and tags and seeds standing objectives without granting authority", async () => {
		const { db, sqlite } = await fixture();
		await seedTedi(db, "tedi-1", ORG, ["existing"]);
		await template(db, {
			orgId: null,
			persona: "MARKETING SOUL",
			standingObjectives: [
				{ title: "Own CMS blog operations", riskLevel: "medium" },
				{ title: "Weekly marketing analytics review", riskLevel: "low" },
				{ title: "Self-improve marketing capability", riskLevel: "low" },
			],
			tags: ["marketing", "cms", "analytics"],
			capabilityProfile: "content_admin",
		});

		const summary = await apply(db);

		expect(summary.personaSet).toBe(true);
		expect(summary.capabilityProfileChange).toBe(
			"not_applied_role_does_not_grant_authority",
		);
		expect(summary.careerStage).toBe("shadow");
		expect(summary.tagsAdded).toEqual(["marketing", "cms", "analytics"]);
		expect(summary.objectivesCreated).toHaveLength(3);
		expect(summary.objectivesUpdated).toHaveLength(0);
		expect(summary.objectivesSkipped).toHaveLength(0);

		const tedi = readTedi(sqlite, "tedi-1");
		expect(tedi?.personality).toBe("MARKETING SOUL");
		expect(tedi?.mcp_capability_profile).toBe("standard");
		// Existing tag preserved, template tags unioned on.
		expect(JSON.parse(tedi?.tags ?? "[]")).toEqual([
			"existing",
			"marketing",
			"cms",
			"analytics",
		]);

		const objectives = await standingObjectives(db);
		expect(objectives).toHaveLength(3);
		// Reused the mission-os first_n standing gate default.
		expect(objectives[0]?.gateConfig).toMatchObject({
			gateType: "always",
			autonomyLevel: "supervised",
		});
	});

	it("is idempotent — re-apply does not duplicate objectives or tags", async () => {
		const { db } = await fixture();
		await seedTedi(db, "tedi-1", ORG);
		await createRoleTemplate(db, EXAMPLE_ROLE_TEMPLATE);

		const first = await apply(db);
		expect(first.objectivesCreated).toHaveLength(3);

		const second = await apply(db);
		expect(second.objectivesCreated).toHaveLength(0);
		expect(second.objectivesUpdated).toHaveLength(0);
		expect(second.objectivesSkipped).toHaveLength(3);
		expect(second.tagsAdded).toHaveLength(0);

		const objectives = await standingObjectives(db);
		expect(objectives).toHaveLength(3);
	});

	it("rejects a different active role before changing persona, tags, or objectives", async () => {
		const { db, sqlite } = await fixture();
		await seedTedi(db, "tedi-1", ORG, ["existing"]);
		await template(db, {
			orgId: null,
			persona: "MARKETING SOUL",
			standingObjectives: [{ title: "Own marketing" }],
			tags: ["marketing"],
		});
		await template(db, {
			orgId: null,
			key: "cto",
			name: "CTO",
			persona: "TECHNOLOGY SOUL",
			standingObjectives: [{ title: "Own technology" }],
			tags: ["technology"],
		});

		await apply(db);
		const before = readTedi(sqlite, "tedi-1");
		const objectivesBefore = sqlite
			.prepare(
				"SELECT title FROM tedi_objectives WHERE tedi_id = ? ORDER BY title",
			)
			.all("tedi-1");

		await expect(apply(db, "cto")).rejects.toMatchObject({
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
		const { db, sqlite } = await fixture();
		await seedTedi(db, "tedi-1", ORG);
		await createRoleTemplate(db, EXAMPLE_ROLE_TEMPLATE);
		await apply(db);
		sqlite
			.prepare(
				`UPDATE tedi_objectives
				 SET approach = 'stale', gate_config = '{"autonomyLevel":"supervised"}'
				 WHERE title = 'Keep example strategy current'`,
			)
			.run();

		const summary = await apply(db);
		expect(summary.objectivesUpdated).toEqual([
			"Keep example strategy current",
		]);
		const objective = (await standingObjectives(db)).find(
			(item) => item.title === "Keep example strategy current",
		);
		expect(objective?.approach).not.toBe("stale");
		expect(objective?.gateConfig).toMatchObject({
			autonomyLevel: "supervised",
			gateType: "always",
		});
	});

	it("enforces the cross-org guard on the target tedi", async () => {
		const { db } = await fixture();
		await seedTedi(db, "tedi-other", OTHER_ORG);
		await createRoleTemplate(db, EXAMPLE_ROLE_TEMPLATE);
		await expect(apply(db, "cmo", "tedi-other")).rejects.toMatchObject({
			name: "RoleTemplateError",
			reason: "tedi_out_of_scope",
		});
	});

	it("does not apply an org-scoped template from another org", async () => {
		const { db } = await fixture();
		await seedTedi(db, "tedi-1", ORG);
		// Template belongs to OTHER_ORG only — invisible to ORG.
		await template(db, {
			orgId: OTHER_ORG,
			key: "secret",
			name: "Secret",
		});
		await expect(apply(db, "secret")).rejects.toMatchObject({
			name: "RoleTemplateError",
			reason: "template_not_found",
		});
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
			} else {
				const fixture = await createPGliteFacade();
				({ db, close } = fixture);
				const [baseline, ...laterMigrations] = readMigrationFiles({
					migrationsFolder: fileURLToPath(
						new URL("../../drizzle-pg", import.meta.url),
					),
				});
				// The initial schema is transactional DDL. Later migrations may
				// contain concurrent indexes that must run separately.
				await fixture.engine.exec(baseline!.sql.join("\n"));
				for (const migration of laterMigrations) {
					for (const statement of migration.sql)
						await fixture.engine.exec(statement);
				}
			}
			await seedOrganizations(db);
		}, 30_000);
		afterAll(async () => {
			await close?.();
		});

		it("copies one platform snapshot and preserves tenant overrides", async () => {
			const source = await template(db, {
				...EXAMPLE_ROLE_TEMPLATE,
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
			expect(
				(await listRoleTemplates(db, { orgId: OTHER_ORG })).data.map(
					(row) => row.id,
				),
			).toEqual([source.id]);
		});
	});
}
