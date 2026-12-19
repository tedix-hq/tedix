import { workspaceOutputFixture } from "../../test/workspace-output-fixture";
import blueprint from "../../../os/dev/demo-pack/work-blueprint.json";
import { policyPacks } from "@tedix/db/schema/control-plane";
import { DatabaseSync } from "node:sqlite";
import { createDbQueryClient } from "@tedix/db/query-client";
import {
	createOsWorkspace,
	getOsWorkspace,
} from "@tedix/db/queries/os-workspaces/workspaces";
import { createOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { listOsWorkApps } from "@tedix/db/queries/os-workspaces/work-apps";
import { osWorkspaces } from "@tedix/db/schema/os-workspaces";
import {
	osGadgets,
	osGadgetRevisions,
	osGadgetCode,
	osGadgetCodeBlobs,
} from "@tedix/db/schema/os-gadgets";
import {
	osBlueprints,
	osBlueprintRevisions,
} from "@tedix/db/schema/os-blueprints";
import {
	osOutputs,
	osOutputRevisions,
} from "@tedix/db/tenant-store/outputs-schema";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it } from "vite-plus/test";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { installDefaultWorkApps } from "./default-work-apps";

function fixture(definition = blueprint) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(
		"CREATE TABLE organizations (id TEXT PRIMARY KEY NOT NULL); INSERT INTO organizations (id) VALUES ('pine-studio'), ('cedar-studio');",
	);
	sqlite.exec(
		schemaDdl(
			policyPacks,
			osWorkspaces,
			osOutputs,
			osOutputRevisions,
			osGadgets,
			osGadgetRevisions,
			osGadgetCode,
			osGadgetCodeBlobs,
			osBlueprints,
			osBlueprintRevisions,
		),
	);
	sqlite
		.prepare(
			"INSERT INTO policy_packs(id,name,slug,scope,target,status,version,published_at,published_by,definition) VALUES('example-onboarding','Example','work-onboarding','system','shared','active',1,'2026-01-01T00:00:00Z','example-admin',?)",
		)
		.run(JSON.stringify({ workOnboarding: { version: 1, definition } }));
	workspaceOutputFixture(sqlite, { uninitialized: true });
	return { sqlite, db: createDbQueryClient(createD1Facade(sqlite)) };
}
const owner = { kind: "user" as const, id: "pine-owner" };

describe("default Work blueprint installation", () => {
	it("names the missing policy for both new and incomplete installations", async () => {
		const { db, sqlite } = fixture({ ...blueprint, gadgets: [] });
		try {
			await installDefaultWorkApps(db, "pine-studio", owner);
			sqlite.exec("DELETE FROM policy_packs");

			for (const organizationId of ["pine-studio", "cedar-studio"]) {
				await expect(
					installDefaultWorkApps(db, organizationId, owner),
				).rejects.toMatchObject({
					code: "SERVICE_UNAVAILABLE",
					message: "Work onboarding is not configured",
				});
			}
		} finally {
			sqlite.close();
		}
	});

	it("keeps tenants isolated and preserves an existing unrelated Work workspace", async () => {
		const { db, sqlite } = fixture();
		try {
			await createOsWorkspace(db, {
				id: crypto.randomUUID(),
				organizationId: "pine-studio",
				name: "Work",
				createdByKind: "user",
				createdById: owner.id,
			});
			const pine = await installDefaultWorkApps(db, "pine-studio", owner);
			const cedar = await installDefaultWorkApps(db, "cedar-studio", owner);
			expect(pine.workspaceId).not.toBe(cedar.workspaceId);
			const pineApps = await listOsWorkApps(
				db,
				"pine-studio",
				{ userIds: [] },
				100,
			);
			const cedarBefore = await listOsWorkApps(
				db,
				"cedar-studio",
				{ userIds: [] },
				100,
			);
			for (const { gadget, revision } of pineApps) {
				const manifest = OsGadgetManifestSchema.parse(
					JSON.parse(revision.manifest),
				);
				const layout =
					manifest.navigation?.work === "deck"
						? { cardLayout: "compact" }
						: { postsPerPage: 2 };
				await createOsGadgetRevision(db, {
					id: crypto.randomUUID(),
					organizationId: "pine-studio",
					gadgetId: gadget.id,
					createdById: owner.id,
					createdByKind: owner.kind,
					expectedRevision: revision.revision,
					manifest: JSON.stringify({
						...manifest,
						config: { ...manifest.config, ...layout },
					}),
				});
			}
			await installDefaultWorkApps(db, "pine-studio", owner);
			const revisions = await listOsWorkApps(
				db,
				"pine-studio",
				{ userIds: [] },
				100,
			);
			expect(
				revisions.map((row) => JSON.parse(row.revision.manifest).config),
			).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ cardLayout: "compact" }),
					expect.objectContaining({ postsPerPage: 2 }),
				]),
			);
			expect(
				await listOsWorkApps(db, "cedar-studio", { userIds: [] }, 100),
			).toEqual(cedarBefore);
			expect(
				await getOsWorkspace(db, {
					organizationId: "cedar-studio",
					workspaceId: pine.workspaceId,
				}),
			).toBeUndefined();
			expect(
				await listOsWorkApps(db, "cedar-studio", { userIds: [] }, 100),
			).toHaveLength(2);
			expect(
				sqlite.prepare("SELECT count(*) AS n FROM os_workspaces").get(),
			).toEqual({ n: 3 });
		} finally {
			sqlite.close();
		}
	});

	it("rolls back a failed install, reports it, and succeeds on retry without orphan rows", async () => {
		const { db, sqlite } = fixture();
		try {
			sqlite.exec(
				"CREATE TRIGGER reject_work_apps BEFORE INSERT ON os_gadget_revisions BEGIN SELECT RAISE(ABORT, 'fictional install failure'); END;",
			);
			await expect(
				installDefaultWorkApps(db, "pine-studio", owner),
			).rejects.toThrow();
			expect(
				sqlite.prepare("SELECT count(*) AS n FROM os_workspaces").get(),
			).toEqual({ n: 0 });
			expect(
				sqlite.prepare("SELECT count(*) AS n FROM os_blueprints").get(),
			).toEqual({ n: 0 });
			sqlite.exec("DROP TRIGGER reject_work_apps;");
			await installDefaultWorkApps(db, "pine-studio", owner);
			expect(
				await listOsWorkApps(db, "pine-studio", { userIds: [] }, 100),
			).toHaveLength(2);
		} finally {
			sqlite.close();
		}
	});
});

it("requires published configuration for a new install but preserves an existing pinned installation after revocation", async () => {
	const { db, sqlite } = fixture();
	const first = await installDefaultWorkApps(db, "pine-studio", owner);
	const before = sqlite
		.prepare("SELECT manifest FROM os_gadget_revisions ORDER BY id")
		.all();
	sqlite.exec("UPDATE policy_packs SET status='archived'");
	expect(await installDefaultWorkApps(db, "pine-studio", owner)).toEqual(first);
	expect(
		sqlite
			.prepare("SELECT manifest FROM os_gadget_revisions ORDER BY id")
			.all(),
	).toEqual(before);
	await expect(
		installDefaultWorkApps(db, "cedar-studio", owner),
	).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	expect(
		sqlite
			.prepare(
				"SELECT count(*) AS n FROM os_workspaces WHERE organization_id='cedar-studio'",
			)
			.get(),
	).toEqual({ n: 0 });
	sqlite.close();
});
