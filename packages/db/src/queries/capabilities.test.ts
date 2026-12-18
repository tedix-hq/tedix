import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { apps } from "../schema/apps";
import { capabilityLinks, orgCapabilities } from "../schema/capabilities";
import { skillEntries } from "../schema/cognitive";
import { organizations } from "../schema/organizations";
import { tediObjectives } from "../schema/tedi-objectives";
import { tedis } from "../schema/tedis";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import {
	archiveCapabilitySubtree,
	createCapability,
	getCapabilityByIdForOrganization,
	getCapabilityBySlug,
	listCapabilities,
	listCapabilitiesByIdsForOrganization,
	updateCapability,
} from "./capabilities";
import {
	getCapabilityCoverage,
	getUnmappedEntities,
} from "./capability-coverage";
import {
	CapabilityDepthError,
	CapabilityLinkEntityError,
	CapabilityParentError,
	CapabilityReadLimitError,
} from "./capability-errors";
import { linkCapability, unlinkCapability } from "./capability-links";
import { getCapabilityTree } from "./capability-tree";

const ORG = "org-1";
const OTHER_ORG = "org-2";
const NOW = "2026-07-16T12:00:00.000Z";

describe.each(["d1", "postgres"] as const)("capabilities (%s)", (store) => {
	let db: DbClient;
	let close: () => void | Promise<void>;
	let idCounter = 0;

	function nextId(prefix: string): string {
		idCounter += 1;
		return `${prefix}-${idCounter}`;
	}

	async function createNode(options: {
		organizationId?: string;
		parentId?: string | null;
		name: string;
		paceLayer?: "innovation" | "differentiation" | "record";
	}) {
		return createCapability(db, {
			id: nextId("cap"),
			organizationId: options.organizationId ?? ORG,
			parentId: options.parentId ?? null,
			name: options.name,
			slug: options.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
			paceLayer: options.paceLayer ?? "differentiation",
			createdAt: NOW,
		});
	}

	async function seedSkill(params: {
		id: string;
		organizationId?: string;
		appId?: string | null;
		title?: string;
		slug?: string;
		lifecycleState?: "active" | "draft" | "archived" | null;
		paceLayer?: "innovation" | "differentiation" | "record";
	}) {
		await db.insert(coreTable(db, skillEntries)).values({
			id: params.id,
			organizationId: params.organizationId ?? ORG,
			appId: params.appId ?? null,
			title: params.title ?? params.id,
			slug: params.slug ?? params.id,
			content: "Skill content",
			lifecycleState:
				params.lifecycleState === undefined ? "active" : params.lifecycleState,
			paceLayer: params.paceLayer ?? "innovation",
		});
	}

	async function seedObjective(params: {
		id: string;
		orgId?: string;
		tediId?: string;
		title?: string;
		status?: (typeof tediObjectives.$inferInsert)["status"];
	}) {
		await db.insert(coreTable(db, tediObjectives)).values({
			id: params.id,
			tediId: params.tediId ?? "tedi-1",
			accountableOwnerType: "tedi",
			accountableOwnerId: params.tediId ?? "tedi-1",
			orgId: params.orgId ?? ORG,
			title: params.title ?? params.id,
			type: "standing",
			status: params.status ?? "active",
			createdAt: NOW,
		});
	}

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
			{ id: ORG, name: "Org 1", slug: ORG },
			{ id: OTHER_ORG, name: "Org 2", slug: OTHER_ORG },
		]);
		await db.insert(coreTable(db, tedis)).values([
			{ id: "tedi-1", organizationId: ORG, name: "Tedi 1", slug: "tedi-1" },
			{
				id: "tedi-real",
				organizationId: ORG,
				name: "Tedi Real",
				slug: "tedi-real",
			},
			{
				id: "tedi-preverified",
				organizationId: ORG,
				name: "Tedi Preverified",
				slug: "tedi-preverified",
			},
		]);
		await db.insert(coreTable(db, apps)).values([
			{ id: "app-1", organizationId: ORG, name: "App 1", slug: "app-1" },
			{
				id: "app-real",
				organizationId: ORG,
				name: "App Real",
				slug: "app-real",
			},
		]);
	}, 30_000);

	beforeEach(async () => {
		idCounter = 0;
		await db.delete(coreTable(db, capabilityLinks));
		await db.delete(coreTable(db, orgCapabilities));
		await db.delete(coreTable(db, skillEntries));
		await db.delete(coreTable(db, tediObjectives));
	});

	afterAll(async () => {
		await close?.();
	});

	describe("capability tree depth enforcement", () => {
		it("allows exactly MAX_CAPABILITY_DEPTH levels and rejects a fourth", async () => {
			const root = await createNode({ name: "Root A" });
			const child = await createNode({ name: "Child A", parentId: root.id });
			const grandchild = await createNode({
				name: "Grandchild A",
				parentId: child.id,
			});
			await expect(
				createNode({ name: "Too Deep", parentId: grandchild.id }),
			).rejects.toBeInstanceOf(CapabilityDepthError);
		});

		it("rejects re-parenting that would push the subtree past the ceiling", async () => {
			const rootA = await createNode({ name: "Root A" });
			const childA = await createNode({
				name: "Child A",
				parentId: rootA.id,
			});
			await createNode({ name: "Grandchild A", parentId: childA.id });
			const rootB = await createNode({ name: "Root B" });
			// rootA has height 3 → under rootB it would reach depth 4.
			await expect(
				updateCapability(db, rootA.id, { parentId: rootB.id, updatedAt: NOW }),
			).rejects.toBeInstanceOf(CapabilityDepthError);
			// The child (height 2) fits under rootB's depth-1 node.
			const childMove = await updateCapability(db, childA.id, {
				parentId: rootB.id,
				updatedAt: NOW,
			});
			expect(childMove?.parentId).toBe(rootB.id);
		});

		it("rejects cycles and self-parenting", async () => {
			const root = await createNode({ name: "Root" });
			const child = await createNode({ name: "Child", parentId: root.id });
			await expect(
				updateCapability(db, root.id, { parentId: child.id, updatedAt: NOW }),
			).rejects.toBeInstanceOf(CapabilityParentError);
			await expect(
				updateCapability(db, root.id, { parentId: root.id, updatedAt: NOW }),
			).rejects.toBeInstanceOf(CapabilityParentError);
		});

		it("rejects cross-org and archived parents", async () => {
			const foreign = await createNode({
				name: "Foreign Root",
				organizationId: OTHER_ORG,
			});
			await expect(
				createNode({ name: "Orphan", parentId: foreign.id }),
			).rejects.toBeInstanceOf(CapabilityParentError);

			const archivedRoot = await createNode({ name: "Archived Root" });
			await archiveCapabilitySubtree(db, archivedRoot.id, NOW);
			await expect(
				createNode({ name: "Child Of Archived", parentId: archivedRoot.id }),
			).rejects.toBeInstanceOf(CapabilityParentError);
		});
	});

	describe("capability links", () => {
		it("link is idempotent — the second call returns the existing row", async () => {
			await seedSkill({ id: "skill-1" });
			const cap = await createNode({ name: "Deploy" });
			const first = await linkCapability(db, {
				id: nextId("link"),
				capabilityId: cap.id,
				organizationId: ORG,
				entityKind: "skill",
				entityId: "skill-1",
				createdAt: NOW,
			});
			const second = await linkCapability(db, {
				id: nextId("link"),
				capabilityId: cap.id,
				organizationId: ORG,
				entityKind: "skill",
				entityId: "skill-1",
				createdAt: NOW,
			});
			expect(first.created).toBe(true);
			expect(second.created).toBe(false);
			expect(second.link.id).toBe(first.link.id);
		});

		it("unlink is idempotent — second removal reports false", async () => {
			await seedObjective({ id: "obj-1" });
			const cap = await createNode({ name: "Deploy" });
			await linkCapability(db, {
				id: nextId("link"),
				capabilityId: cap.id,
				organizationId: ORG,
				entityKind: "objective",
				entityId: "obj-1",
				createdAt: NOW,
			});
			const first = await unlinkCapability(db, {
				capabilityId: cap.id,
				entityKind: "objective",
				entityId: "obj-1",
			});
			const second = await unlinkCapability(db, {
				capabilityId: cap.id,
				entityKind: "objective",
				entityId: "obj-1",
			});
			expect(first).toBe(true);
			expect(second).toBe(false);
		});

		it("rejects a link to a fabricated entity id with a typed not_found error", async () => {
			const cap = await createNode({ name: "Deploy" });
			const attempt = linkCapability(db, {
				id: nextId("link"),
				capabilityId: cap.id,
				organizationId: ORG,
				entityKind: "skill",
				entityId: "skill-does-not-exist",
				createdAt: NOW,
			});
			await expect(attempt).rejects.toBeInstanceOf(CapabilityLinkEntityError);
			await expect(attempt).rejects.toMatchObject({ reason: "not_found" });
		});

		it("rejects a link to another org's entity with a typed wrong_org error", async () => {
			await seedSkill({ id: "skill-foreign-org", organizationId: OTHER_ORG });
			const cap = await createNode({ name: "Deploy" });
			await expect(
				linkCapability(db, {
					id: nextId("link"),
					capabilityId: cap.id,
					organizationId: ORG,
					entityKind: "skill",
					entityId: "skill-foreign-org",
					createdAt: NOW,
				}),
			).rejects.toMatchObject({
				name: "CapabilityLinkEntityError",
				reason: "wrong_org",
			});
		});

		it("skipEntityValidation bypasses the target check for trusted bulk seeding", async () => {
			const cap = await createNode({ name: "Deploy" });
			const { link, created } = await linkCapability(db, {
				id: nextId("link"),
				capabilityId: cap.id,
				organizationId: ORG,
				entityKind: "tedi",
				entityId: "tedi-preverified",
				createdAt: NOW,
				skipEntityValidation: true,
			});
			expect(created).toBe(true);
			expect(link.entityId).toBe("tedi-preverified");
		});

		it("validates every link kind against its own table", async () => {
			const cap = await createNode({ name: "Deploy" });
			for (const [entityKind, entityId] of [
				["tedi", "tedi-real"],
				["app", "app-real"],
			] as const) {
				const { created } = await linkCapability(db, {
					id: nextId("link"),
					capabilityId: cap.id,
					organizationId: ORG,
					entityKind,
					entityId,
					createdAt: NOW,
				});
				expect(created).toBe(true);
			}
			await expect(
				linkCapability(db, {
					id: nextId("link"),
					capabilityId: cap.id,
					organizationId: ORG,
					entityKind: "app",
					entityId: "app-missing",
					createdAt: NOW,
				}),
			).rejects.toMatchObject({ reason: "not_found" });
		});
	});

	describe("coverage report", () => {
		it("computes per-capability counts, skill maturity mix, and distinct totals", async () => {
			await seedSkill({
				id: "skill-active",
				title: "Active Skill",
				slug: "active-skill",
				lifecycleState: "active",
				paceLayer: "differentiation",
			});
			await seedSkill({
				id: "skill-draft",
				title: "Draft Skill",
				slug: "draft-skill",
				lifecycleState: "draft",
				paceLayer: "innovation",
			});
			await seedObjective({ id: "obj-1" });
			const capA = await createNode({ name: "Deploy", paceLayer: "record" });
			const capB = await createNode({ name: "Docs" });
			const child = await createNode({ name: "Canary", parentId: capA.id });

			for (const [entityKind, entityId] of [
				["skill", "skill-active"],
				["skill", "skill-draft"],
				["tedi", "tedi-1"],
				["objective", "obj-1"],
			] as const) {
				await linkCapability(db, {
					id: nextId("link"),
					capabilityId: capA.id,
					organizationId: ORG,
					entityKind,
					entityId,
					createdAt: NOW,
				});
			}
			// skill-active also supports capB — must count once in totals.
			await linkCapability(db, {
				id: nextId("link"),
				capabilityId: capB.id,
				organizationId: ORG,
				entityKind: "skill",
				entityId: "skill-active",
				createdAt: NOW,
			});

			const report = await getCapabilityCoverage(db, ORG);
			const entryA = report.capabilities.find(
				(c) => c.capabilityId === capA.id,
			);
			const entryB = report.capabilities.find(
				(c) => c.capabilityId === capB.id,
			);
			const entryChild = report.capabilities.find(
				(c) => c.capabilityId === child.id,
			);

			expect(entryA).toMatchObject({
				linkedSkillCount: 2,
				linkedTediCount: 1,
				linkedObjectiveCount: 1,
				linkedAppCount: 0,
				depth: 1,
				paceLayer: "record",
			});
			expect(entryA?.skillLifecycleMix).toEqual({ active: 1, draft: 1 });
			expect(entryA?.skillPaceLayerMix).toEqual({
				differentiation: 1,
				innovation: 1,
			});
			expect(entryB?.linkedSkillCount).toBe(1);
			expect(entryChild?.depth).toBe(2);
			expect(report.totals).toEqual({
				capabilityCount: 3,
				mappedSkillCount: 2,
				mappedTediCount: 1,
				mappedObjectiveCount: 1,
				mappedAppCount: 0,
			});
		});
	});

	describe("unmapped-entity report", () => {
		it("lists org skills and active objectives with no capability link", async () => {
			await seedSkill({
				id: "skill-linked",
				title: "Linked Skill",
				slug: "linked-skill",
				lifecycleState: "active",
				paceLayer: "differentiation",
			});
			await seedSkill({
				id: "skill-gap",
				title: "Gap Skill",
				slug: "gap-skill",
				lifecycleState: "draft",
				paceLayer: "innovation",
			});
			await seedSkill({
				id: "skill-null-lifecycle",
				title: "Unlabeled Skill",
				slug: "unlabeled-skill",
				lifecycleState: null,
			});
			await seedSkill({
				id: "skill-app-scoped",
				appId: "app-1",
				title: "App Docs Skill",
				slug: "app-docs",
				lifecycleState: "active",
			});
			await seedSkill({
				id: "skill-archived",
				title: "Archived Skill",
				slug: "old-skill",
				lifecycleState: "archived",
				paceLayer: "innovation",
			});
			await seedSkill({
				id: "skill-foreign",
				organizationId: OTHER_ORG,
				title: "Foreign Skill",
				slug: "foreign",
				lifecycleState: "active",
			});
			await seedObjective({ id: "obj-linked", title: "Linked Objective" });
			await seedObjective({ id: "obj-gap", title: "Gap Objective" });
			await seedObjective({
				id: "obj-paused",
				title: "Paused Objective",
				status: "paused",
			});

			const cap = await createNode({ name: "Deploy" });
			await linkCapability(db, {
				id: nextId("link"),
				capabilityId: cap.id,
				organizationId: ORG,
				entityKind: "skill",
				entityId: "skill-linked",
				createdAt: NOW,
			});
			await linkCapability(db, {
				id: nextId("link"),
				capabilityId: cap.id,
				organizationId: ORG,
				entityKind: "objective",
				entityId: "obj-linked",
				createdAt: NOW,
			});

			const report = await getUnmappedEntities(db, ORG);
			// NULL lifecycle counts as draft (unmapped), NOT archived — `<>
			// 'archived'` alone is NULL for NULL rows and silently dropped them.
			expect(report.skills.map((s) => s.id)).toEqual([
				"skill-gap",
				"skill-null-lifecycle",
			]);
			expect(report.objectives.map((o) => o.id)).toEqual(["obj-gap"]);
			expect(report.totals).toEqual({
				unmappedSkillCount: 2,
				unmappedObjectiveCount: 1,
				skillTotal: 3,
				objectiveTotal: 2,
			});

			const withAppScoped = await getUnmappedEntities(db, ORG, {
				includeAppScopedSkills: true,
			});
			expect(withAppScoped.skills.map((s) => s.id).sort()).toEqual([
				"skill-app-scoped",
				"skill-gap",
				"skill-null-lifecycle",
			]);
		});
	});

	describe("tree + archive", () => {
		it("assembles the org tree and archive removes the whole subtree from it", async () => {
			const root = await createNode({ name: "Root" });
			const child = await createNode({ name: "Child", parentId: root.id });
			const grandchild = await createNode({
				name: "Grandchild",
				parentId: child.id,
			});
			const sibling = await createNode({ name: "Sibling Root" });

			const tree = await getCapabilityTree(db, ORG);
			expect(tree.map((n) => n.id).sort()).toEqual(
				[root.id, sibling.id].sort(),
			);
			const rootNode = tree.find((n) => n.id === root.id);
			expect(rootNode?.children[0]?.id).toBe(child.id);
			expect(rootNode?.children[0]?.children[0]?.id).toBe(grandchild.id);

			const archived = await archiveCapabilitySubtree(db, root.id, NOW);
			expect(archived.map((c) => c.id).sort()).toEqual(
				[root.id, child.id, grandchild.id].sort(),
			);
			// Idempotent: nothing left to archive on the second pass.
			const rearchived = await archiveCapabilitySubtree(db, root.id, NOW);
			expect(rearchived).toHaveLength(0);

			const after = await getCapabilityTree(db, ORG);
			expect(after.map((n) => n.id)).toEqual([sibling.id]);

			const archivedList = await listCapabilities(db, {
				organizationId: ORG,
				status: "archived",
			});
			expect(archivedList.total).toBe(3);
		});
	});

	describe("read limits", () => {
		it("refuses a tree or coverage read over its limit instead of truncating", async () => {
			await createNode({ name: "One" });
			await createNode({ name: "Two" });
			await createNode({ name: "Three" });

			expect(await getCapabilityTree(db, ORG, { maxRows: 3 })).toHaveLength(3);
			await expect(
				getCapabilityTree(db, ORG, { maxRows: 2 }),
			).rejects.toBeInstanceOf(CapabilityReadLimitError);
			await expect(
				getCapabilityCoverage(db, ORG, { maxCapabilityRows: 2 }),
			).rejects.toBeInstanceOf(CapabilityReadLimitError);

			const one = await createNode({ name: "Four" });
			await seedSkill({ id: "skill-a" });
			await seedSkill({ id: "skill-b" });
			await linkCapability(db, {
				id: nextId("link"),
				organizationId: ORG,
				capabilityId: one.id,
				entityKind: "skill",
				entityId: "skill-a",
				createdAt: NOW,
			});
			await linkCapability(db, {
				id: nextId("link"),
				organizationId: ORG,
				capabilityId: one.id,
				entityKind: "skill",
				entityId: "skill-b",
				createdAt: NOW,
			});
			await expect(
				getCapabilityCoverage(db, ORG, { maxLinkRows: 1 }),
			).rejects.toBeInstanceOf(CapabilityReadLimitError);
			const report = await getCapabilityCoverage(db, ORG, {
				maxLinkRows: 2,
			});
			expect(report.totals.capabilityCount).toBe(4);
		});
	});

	describe("tenant-scoped capability lookup", () => {
		it("does not resolve a capability through another organization", async () => {
			const capability = await createNode({ name: "Deploy" });
			expect(
				(await getCapabilityByIdForOrganization(db, ORG, capability.id))?.id,
			).toBe(capability.id);
			expect(
				await getCapabilityByIdForOrganization(db, OTHER_ORG, capability.id),
			).toBeUndefined();
			const foreign = await createNode({
				name: "Foreign",
				organizationId: OTHER_ORG,
			});
			expect(
				await listCapabilitiesByIdsForOrganization(db, ORG, [
					capability.id,
					foreign.id,
					"missing",
				]),
			).toEqual([capability]);
			expect((await getCapabilityBySlug(db, ORG, "deploy"))?.id).toBe(
				capability.id,
			);
			expect(
				await getCapabilityBySlug(db, OTHER_ORG, "deploy"),
			).toBeUndefined();
		});
	});
});
