/**
 * Memory policy layers: who may change which layer, that a change is a new
 * revision checked against the one it was made from, and that reset and
 * rollback leave a history instead of rewriting it.
 */
import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { apps, appTools } from "@tedix/db/schema";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { memoryPolicyRevisions } from "@tedix/db/schema/memory-policy";
import {
	osWorkspaceAccessEdges,
	osWorkspaceCollaborators,
	osWorkspaceShareLinks,
} from "@tedix/db/schema/os-collaborators";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import {
	osWorkspaceResources,
	osWorkspaces,
} from "@tedix/db/schema/os-workspaces";
import { osOutputs } from "@tedix/db/tenant-store/outputs-schema";
import { tedis } from "@tedix/db/schema/tedis";
import { userConfigs } from "@tedix/db/schema/user-configs";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import type { BaseContext } from "../orpc";

vi.mock("../../lib/descope-management", () => ({
	getDescopeManagement: () => ({}),
}));

const { osWorkspacesContractRouter } = await import("./os-workspaces");

const ADMIN = "member-ada";
const OWNER = "member-robin";
const OTHER = "member-kai";
const TEDI = "10000000-0000-4000-8000-0000000000aa";
const FOREIGN_TEDI = "10000000-0000-4000-8000-0000000000bb";

function createEnv(): CloudflareEnv {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec("PRAGMA foreign_keys = OFF;");
	sqlite.exec(
		schemaDdl(
			tedis,
			osWorkspaces,
			osOutputs,
			osWorkspaceResources,
			apps,
			appTools,
			userConfigs,
			auditEvents,
			organizationMembers,
			memoryPolicyRevisions,
			osWorkspaceAccessEdges,
			osWorkspaceCollaborators,
			osWorkspaceShareLinks,
		),
	);
	sqlite.exec(`
		CREATE TABLE organizations (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL);
		INSERT INTO organizations (id, name) VALUES ('org-1', 'Fictional Org'), ('org-2', 'Other Org');
		INSERT INTO organization_members (id, organization_id, descope_user_id, email, role, status)
		VALUES ('m-ada','org-1','member-ada','ada@example.test','admin','active'),
		       ('m-robin','org-1','member-robin','robin@example.test','member','active'),
		       ('m-kai','org-1','member-kai','kai@example.test','member','active');
		INSERT INTO tedis (id, organization_id, owner_user_id, name, slug)
		VALUES ('${TEDI}','org-1','member-robin','Scout','scout'),
		       ('${FOREIGN_TEDI}','org-2','member-robin','Elsewhere','elsewhere');
	`);
	workspaceOutputFixture(sqlite);
	return {
		ENVIRONMENT: "test",
		API_URL: "https://api.tedix.test",
		DB: createD1Facade(sqlite),
	} as CloudflareEnv;
}

function person(env: CloudflareEnv, sub: string) {
	return createRouterClient(osWorkspacesContractRouter, {
		context: {
			authType: "user",
			db: createDbClient(env.DB) as BaseContext["db"],
			env,
			headers: new Headers(),
			organizationId: "org-1",
			url: new URL("https://api.tedix.test/rpc/os-workspaces"),
			user: {
				aud: "test",
				dct: "tenant-1",
				exp: 2,
				iat: 1,
				iss: "https://auth.tedix.test",
				permissions: ["os:read", "os:author", "os:admin"],
				roles: [],
				sub,
			},
		} as BaseContext,
	});
}

async function setup() {
	const env = createEnv();
	const admin = person(env, ADMIN);
	const owner = person(env, OWNER);
	const other = person(env, OTHER);
	const { workspace } = await owner.workspaces.create({
		name: "Robin's notes",
		visibility: "private",
	});
	const { workspace: shared } = await admin.workspaces.create({
		name: "Team notes",
		visibility: "org",
	});
	return { env, admin, owner, other, workspaceId: workspace.id, shared };
}

describe("memory policy", () => {
	it("resolves layers, keeps organization requirements and lets each layer reset to inherit", async () => {
		const { admin, owner, workspaceId, shared } = await setup();
		await expect(
			owner.workspaces.saveMemoryPolicy({
				workspaceId,
				layer: "organization",
				expectedRevision: 0,
				overrides: { retentionDays: 10 },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await admin.workspaces.saveMemoryPolicy({
			workspaceId: shared.id,
			layer: "organization",
			expectedRevision: 0,
			overrides: {
				retentionDays: 30,
				learnFromRunReports: false,
				extraExclusions: ["Roadmap"],
			},
		});
		await owner.workspaces.saveMemoryPolicy({
			workspaceId,
			layer: "workspace",
			expectedRevision: 0,
			overrides: {
				digestDays: 3,
				learnFromRunReports: true,
				extraExclusions: ["budget"],
			},
			changeSummary: "Shorter digest",
		});
		const view = await owner.workspaces.readMemoryPolicy({ workspaceId });
		expect(view.effective).toMatchObject({
			retentionDays: 30,
			digestDays: 3,
			activeNoteLimit: 40,
			learnFromRunReports: false,
			extraExclusions: ["roadmap", "budget"],
		});
		expect(view.sources).toMatchObject({
			retentionDays: ["organization"],
			digestDays: ["workspace"],
			activeNoteLimit: ["platform"],
			learnFromRunReports: ["organization"],
			extraExclusions: ["organization", "workspace"],
		});
		expect(
			view.layers.map(({ layer, canEdit, revision }) => ({
				layer,
				canEdit,
				revision,
			})),
		).toEqual([
			{ layer: "organization", canEdit: false, revision: 1 },
			{ layer: "workspace", canEdit: true, revision: 1 },
		]);
		// Another workspace in the organization inherits nothing from this one.
		expect(
			(await admin.workspaces.readMemoryPolicy({ workspaceId: shared.id }))
				.effective,
		).toMatchObject({ digestDays: 7, extraExclusions: ["roadmap"] });

		await owner.workspaces.saveMemoryPolicy({
			workspaceId,
			layer: "workspace",
			expectedRevision: 1,
			overrides: {},
			changeSummary: "Reset to inherited",
		});
		const reset = await owner.workspaces.readMemoryPolicy({ workspaceId });
		expect(reset.effective.digestDays).toBe(7);
		expect(reset.sources.digestDays).toEqual(["platform"]);
		expect(reset.layers[1]!.history.map((entry) => entry.revision)).toEqual([
			2, 1,
		]);
	});

	it("refuses a stale save, and rollback appends the earlier revision", async () => {
		const { owner, workspaceId } = await setup();
		const first = await owner.workspaces.saveMemoryPolicy({
			workspaceId,
			layer: "workspace",
			expectedRevision: 0,
			overrides: { activeNoteLimit: 5 },
		});
		await owner.workspaces.saveMemoryPolicy({
			workspaceId,
			layer: "workspace",
			expectedRevision: 1,
			overrides: { activeNoteLimit: 12 },
		});
		await expect(
			owner.workspaces.saveMemoryPolicy({
				workspaceId,
				layer: "workspace",
				expectedRevision: 1,
				overrides: { activeNoteLimit: 20 },
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			owner.workspaces.rollbackMemoryPolicy({
				workspaceId,
				layer: "workspace",
				expectedRevision: 1,
				revisionId: first.revisionId,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const restored = await owner.workspaces.rollbackMemoryPolicy({
			workspaceId,
			layer: "workspace",
			expectedRevision: 2,
			revisionId: first.revisionId,
		});
		expect(restored.revision).toBe(3);
		const view = await owner.workspaces.readMemoryPolicy({ workspaceId });
		expect(view.effective.activeNoteLimit).toBe(5);
		expect(view.layers[1]!.history[0]).toMatchObject({
			revision: 3,
			rollbackOfRevisionId: first.revisionId,
			changeSummary: "Restored revision 1.",
		});
	});

	it("keeps platform floors and limits tedi preferences to their owner and organization", async () => {
		const { owner, other, admin, workspaceId } = await setup();
		for (const overrides of [
			{ retentionDays: 0 },
			{ activeNoteLimit: 1000 },
			{ minLessonChars: 2 },
			{ extraExclusions: ["(.*)"] },
		])
			await expect(
				owner.workspaces.saveMemoryPolicy({
					workspaceId,
					layer: "workspace",
					expectedRevision: 0,
					overrides,
				}),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			owner.workspaces.saveMemoryPolicy({
				workspaceId,
				layer: "workspace",
				expectedRevision: 0,
				overrides: { minLessonChars: 200, maxLessonChars: 100 },
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		// A private workspace is not readable by another member.
		await expect(
			other.workspaces.readMemoryPolicy({ workspaceId }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			owner.workspaces.readMemoryPolicy({ workspaceId, tediId: FOREIGN_TEDI }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });

		await owner.workspaces.saveMemoryPolicy({
			workspaceId,
			layer: "tedi",
			tediId: TEDI,
			expectedRevision: 0,
			overrides: { reviewRunReports: true, retentionDays: 14 },
		});
		const withTedi = await owner.workspaces.readMemoryPolicy({
			workspaceId,
			tediId: TEDI,
		});
		expect(withTedi.effective).toMatchObject({
			reviewRunReports: true,
			retentionDays: 14,
		});
		expect(withTedi.sources.retentionDays).toEqual(["tedi"]);
		expect(
			(await owner.workspaces.readMemoryPolicy({ workspaceId })).effective
				.retentionDays,
		).toBe(90);
		const { workspace: kaiSpace } = await other.workspaces.create({
			name: "Kai's notes",
			visibility: "private",
		});
		await expect(
			other.workspaces.saveMemoryPolicy({
				workspaceId: kaiSpace.id,
				layer: "tedi",
				tediId: TEDI,
				expectedRevision: 1,
				overrides: {},
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			admin.workspaces.saveMemoryPolicy({
				workspaceId,
				layer: "workspace",
				expectedRevision: 0,
				overrides: {},
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});
