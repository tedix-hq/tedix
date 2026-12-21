import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { createDbQueryClient, type DbQueryClient } from "../../query-client";
import { createD1Facade, type D1FacadeOptions } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { createMigratedPostgres } from "../../test/test-postgres";
import { osGadgetCode, osGadgetCodeBlobs } from "../../schema/os-gadgets";
import { createOsGadget, getOsGadget } from "./gadgets";
import {
	createOsGadgetRevision,
	getOsGadgetCode,
	getOsGadgetCodeHash,
	listOsGadgetRevisions,
} from "./gadget-revisions";
import { listOsWorkApps } from "./work-apps";
import { OsGadgetManifestUnrenderableError } from "./gadget-manifest-guard";

const gadget = {
	id: "gd-1",
	organizationId: "org-1",
	workspaceId: "ws-1",
	name: "Inbox Triage",
	createdByKind: "tedi" as const,
	createdById: "tedi-1",
};

async function fixture(store: "d1" | "postgres", options?: D1FacadeOptions) {
	let db: DbQueryClient;
	if (store === "postgres") {
		const postgres = await createMigratedPostgres();
		onTestFinished(postgres.close);
		db = postgres.db;
	} else {
		const sqlite = createMigratedSqlite();
		onTestFinished(() => sqlite.close());
		db = createDbQueryClient(createD1Facade(sqlite, options));
	}
	await db.batch([
		db.run(sql`INSERT INTO organizations (id, name, slug)
			VALUES ('org-1', 'Org 1', 'org-1'), ('org-2', 'Org 2', 'org-2')`),
		db.run(sql`INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id)
			VALUES (${gadget.workspaceId}, ${gadget.organizationId}, 'Operations', 'user', 'u-1')`),
	]);
	await createOsGadget(db, gadget);
	return db;
}

function revisionParams(id: string, expectedRevision?: number) {
	return {
		id,
		organizationId: gadget.organizationId,
		gadgetId: gadget.id,
		manifest: '{"entry":"main.tsx","capabilities":[]}',
		createdByKind: "tedi" as const,
		createdById: "tedi-1",
		expectedRevision,
	};
}

for (const store of ["d1", "postgres"] as const) {
	describe(`os gadgets: ${store}`, () => {
		it("finds an installed app by entry without adding it to Work navigation", async () => {
			const db = await fixture(store);
			const entry = "tedix:app/kernel-traces";
			const viewer = { userIds: [], onlyWorkspaceIds: [gadget.workspaceId] };
			await createOsGadgetRevision(db, {
				...revisionParams("rev-1"),
				manifest: JSON.stringify({
					entry,
					capabilities: [],
					config: { version: 1 },
				}),
			});
			const found = await listOsWorkApps(db, gadget.organizationId, viewer, 1, {
				entry,
			});
			expect(found.map((row) => row.gadget.id)).toEqual([gadget.id]);
			expect(
				await listOsWorkApps(db, gadget.organizationId, viewer, 1),
			).toEqual([]);
			expect(await listOsWorkApps(db, "org-2", viewer, 1, { entry })).toEqual(
				[],
			);
		});

		it("finds project dashboard copies without navigation flags in a visible workspace", async () => {
			const db = await fixture(store);
			const projectId = "00000000-0000-4000-8000-000000000020";
			await createOsGadget(db, { ...gadget, id: "overview", name: "Overview" });
			for (const [id, scope] of [
				[gadget.id, { kind: "project", projectId }],
				["overview", { kind: "organization" }],
			] as const) {
				await createOsGadgetRevision(db, {
					...revisionParams(`${id}-revision`),
					gadgetId: id,
					manifest: JSON.stringify({
						entry: "tedix:runtime/v1",
						capabilities: [],
						config: { version: 1, settings: { workView: "dashboard", scope } },
					}),
				});
			}
			const filter = {
				workspaceId: gadget.workspaceId,
				projectDashboards: true,
			};
			const list = (onlyWorkspaceIds: string[]) =>
				listOsWorkApps(
					db,
					gadget.organizationId,
					{ userIds: [], onlyWorkspaceIds },
					10,
					filter,
				);
			expect(
				(await list([gadget.workspaceId])).map(({ gadget }) => gadget.id),
			).toEqual([gadget.id]);
			expect(await list(["other-workspace"])).toEqual([]);
		});
		it("refuses Work dashboard settings the panel cannot render", async () => {
			const db = await fixture(store);
			const settings = { workView: "dashboard", scope: { kind: "project" } };
			await expect(
				createOsGadgetRevision(db, {
					...revisionParams("rev-1"),
					manifest: JSON.stringify({
						entry: "tedix:runtime/v1",
						capabilities: [],
						config: { version: 1, settings },
					}),
				}),
			).rejects.toThrow(OsGadgetManifestUnrenderableError);
			expect(
				await listOsGadgetRevisions(db, {
					organizationId: "org-1",
					gadgetId: "gd-1",
				}),
			).toEqual([]);
		});

		it("keeps code and lineage from the winning revision only", async () => {
			const db = await fixture(store);
			const files = JSON.stringify({
				"server.js": "export {}",
				"client.js": "",
			});
			await createOsGadgetRevision(db, {
				...revisionParams("rev-1", 0),
				sourceBlueprintRevisionId: "template-1",
				code: { files, codeLength: 9 },
			});
			expect(
				await getOsGadgetCode(db, {
					organizationId: "org-1",
					revisionId: "rev-1",
				}),
			).toMatchObject({ gadgetId: "gd-1", files, codeLength: 9 });
			expect(
				await getOsGadgetCode(db, {
					organizationId: "org-2",
					revisionId: "rev-1",
				}),
			).toBeUndefined();
			expect(
				await getOsGadgetCodeHash(db, {
					organizationId: "org-1",
					revisionId: "rev-1",
				}),
			).toMatchObject({
				filesSha256: createHash("sha256").update(files).digest("hex"),
				codeLength: 9,
			});
			expect(
				await getOsGadgetCodeHash(db, {
					organizationId: "org-2",
					revisionId: "rev-1",
				}),
			).toBeUndefined();
			const stale = await createOsGadgetRevision(db, {
				...revisionParams("rev-2", 0),
				sourceBlueprintRevisionId: "template-2",
				code: { files: '{"server.js":"x"}', codeLength: 1 },
			});
			expect(stale).toEqual({ ok: false, reason: "revision_conflict" });
			expect(
				await getOsGadget(db, { organizationId: "org-1", gadgetId: "gd-1" }),
			).toMatchObject({
				currentRevisionId: "rev-1",
				sourceBlueprintRevisionId: "template-1",
			});
			expect(
				await getOsGadgetCode(db, {
					organizationId: "org-1",
					revisionId: "rev-2",
				}),
			).toBeUndefined();
			expect(
				await db.select().from(coreTable(db, osGadgetCodeBlobs)),
			).toHaveLength(1);
		});

		it("refuses missing and dangling blob pointers", async () => {
			const db = await fixture(store);
			await createOsGadgetRevision(db, revisionParams("rev-1"));
			await createOsGadgetRevision(db, revisionParams("rev-2"));
			for (const [revisionId, files, filesSha256] of [
				["rev-1", '{"server.js":"old!"}', null],
				["rev-2", "", "0".repeat(64)],
			] as const)
				await db.insert(coreTable(db, osGadgetCode)).values({
					revisionId,
					organizationId: "org-1",
					gadgetId: "gd-1",
					files,
					codeLength: 4,
					filesSha256,
				});
			await expect(
				getOsGadgetCode(db, { organizationId: "org-1", revisionId: "rev-1" }),
			).rejects.toThrow("Gadget code files are missing");
			await expect(
				getOsGadgetCode(db, { organizationId: "org-1", revisionId: "rev-2" }),
			).rejects.toThrow("Gadget code files are missing");
		});

		it("admits one of two competing revision CAS batches", async () => {
			const db = await fixture(store);
			const results = await Promise.all([
				createOsGadgetRevision(db, revisionParams("first", 0)),
				createOsGadgetRevision(db, revisionParams("second", 0)),
			]);
			expect(results.filter((result) => result.ok)).toHaveLength(1);
			expect(
				await listOsGadgetRevisions(db, {
					organizationId: "org-1",
					gadgetId: "gd-1",
				}),
			).toHaveLength(1);
		});

		it("rolls back revision and code writes if advancing the pointer fails", async () => {
			const db = await fixture(store);
			if (store === "postgres") {
				await db.run(
					sql`CREATE FUNCTION refuse_pointer() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'pointer refused'; END $$`,
				);
				await db.run(
					sql`CREATE TRIGGER refuse_pointer BEFORE UPDATE ON os_gadgets FOR EACH ROW EXECUTE FUNCTION refuse_pointer()`,
				);
			} else {
				await db.run(
					sql`CREATE TRIGGER refuse_pointer BEFORE UPDATE ON os_gadgets BEGIN SELECT RAISE(ABORT, 'pointer refused'); END`,
				);
			}
			await expect(
				createOsGadgetRevision(db, {
					...revisionParams("rollback", 0),
					code: { files: '{"server.js":"rollback"}', codeLength: 8 },
				}),
			).rejects.toThrow();
			expect(
				await listOsGadgetRevisions(db, {
					organizationId: "org-1",
					gadgetId: "gd-1",
				}),
			).toEqual([]);
			expect(await db.select().from(coreTable(db, osGadgetCodeBlobs))).toEqual(
				[],
			);
		});

		it.skipIf(store === "postgres")(
			"loses the CAS to a competing writer landing inside the write window",
			async () => {
				let injected = false;
				const db = await fixture(store, {
					onPrepare: (query, raw) => {
						if (!injected && /insert into "os_gadget_revisions"/i.test(query)) {
							injected = true;
							raw
								.prepare(
									`INSERT INTO os_gadget_revisions
								(id, organization_id, gadget_id, revision, manifest, created_by_kind, created_by_id)
								VALUES ('rev-race', 'org-1', 'gd-1', 1, '{}', 'user', 'u-2')`,
								)
								.run();
						}
					},
				});
				const result = await createOsGadgetRevision(
					db,
					revisionParams("rev-1", 0),
				);
				expect(result).toEqual({ ok: false, reason: "revision_conflict" });
			},
		);

		it("refuses to write a revision for another organization's gadget", async () => {
			const db = await fixture(store);
			expect(
				await createOsGadgetRevision(db, {
					...revisionParams("rev-x"),
					organizationId: "org-2",
				}),
			).toEqual({ ok: false, reason: "gadget_not_found" });
			expect(
				await listOsGadgetRevisions(db, {
					organizationId: "org-2",
					gadgetId: gadget.id,
				}),
			).toEqual([]);
		});
	});
}
