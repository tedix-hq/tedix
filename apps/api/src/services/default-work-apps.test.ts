import { workspaceOutputFixture } from "../../test/workspace-output-fixture";
import { createWorkspaceTestCore } from "../../test/workspace-test-core";
import blueprint from "../../../os/dev/demo-pack/work-blueprint.json";
import {
	createOsWorkspace,
	getOsWorkspace,
} from "@tedix/db/queries/os-workspaces/workspaces";
import { createOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { listOsWorkApps } from "@tedix/db/queries/os-workspaces/work-apps";
import { describe, expect, it } from "vite-plus/test";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { installDefaultWorkApps } from "./default-work-apps";

async function fixture(definition = blueprint) {
	const { db, engine } = await createWorkspaceTestCore(
		"pine-studio",
		"cedar-studio",
	);
	await engine.query(
		"INSERT INTO policy_packs(id,name,slug,scope,target,status,version,published_at,published_by,definition) VALUES('example-onboarding','Example','work-onboarding','system','shared','active',1,'2026-01-01T00:00:00Z','example-admin',$1)",
		[JSON.stringify({ workOnboarding: { version: 1, definition } })],
	);
	workspaceOutputFixture(db, { uninitialized: true });
	return { db, engine };
}
const owner = { kind: "user" as const, id: "pine-owner" };

describe("default Work blueprint installation", () => {
	it("names the missing policy for both new and incomplete installations", async () => {
		const { db, engine } = await fixture({ ...blueprint, gadgets: [] });
		await installDefaultWorkApps(db, "pine-studio", owner);
		await engine.exec("DELETE FROM policy_packs");

		for (const organizationId of ["pine-studio", "cedar-studio"]) {
			await expect(
				installDefaultWorkApps(db, organizationId, owner),
			).rejects.toMatchObject({
				code: "SERVICE_UNAVAILABLE",
				message: "Work onboarding is not configured",
			});
		}
	});

	it("keeps tenants isolated and preserves an existing unrelated Work workspace", async () => {
		const { db, engine } = await fixture();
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
			(await engine.query("SELECT id FROM os_workspaces")).rows,
		).toHaveLength(3);
	});

	it("rolls back a failed install, reports it, and succeeds on retry without orphan rows", async () => {
		const { db, engine } = await fixture();
		await engine.exec(`
				CREATE FUNCTION reject_work_apps() RETURNS trigger LANGUAGE plpgsql AS $$
				BEGIN RAISE EXCEPTION 'fictional install failure'; END;
				$$;
				CREATE TRIGGER reject_work_apps BEFORE INSERT ON os_gadget_revisions
				FOR EACH ROW EXECUTE FUNCTION reject_work_apps();
			`);
		await expect(
			installDefaultWorkApps(db, "pine-studio", owner),
		).rejects.toThrow();
		expect(
			(await engine.query("SELECT id FROM os_workspaces")).rows,
		).toHaveLength(0);
		expect(
			(await engine.query("SELECT id FROM os_blueprints")).rows,
		).toHaveLength(0);
		await engine.exec("DROP TRIGGER reject_work_apps ON os_gadget_revisions");
		await installDefaultWorkApps(db, "pine-studio", owner);
		expect(
			await listOsWorkApps(db, "pine-studio", { userIds: [] }, 100),
		).toHaveLength(2);
	});
});

it("requires published configuration for a new install but preserves an existing pinned installation after revocation", async () => {
	const { db, engine } = await fixture();
	const first = await installDefaultWorkApps(db, "pine-studio", owner);
	const manifests = "SELECT manifest FROM os_gadget_revisions ORDER BY id";
	const before = (await engine.query(manifests)).rows;
	await engine.exec("UPDATE policy_packs SET status='archived'");
	expect(await installDefaultWorkApps(db, "pine-studio", owner)).toEqual(first);
	expect((await engine.query(manifests)).rows).toEqual(before);
	await expect(
		installDefaultWorkApps(db, "cedar-studio", owner),
	).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	expect(
		(
			await engine.query(
				"SELECT id FROM os_workspaces WHERE organization_id='cedar-studio'",
			)
		).rows,
	).toHaveLength(0);
});
