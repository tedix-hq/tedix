import { createRouterClient } from "@orpc/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import {
	createWorkspaceTestCore,
	workspaceTestRequest,
} from "../../../test/workspace-test-core";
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

async function setup() {
	const { db, engine, url } = await createWorkspaceTestCore("org-1", "org-2");
	await engine.exec(`
		INSERT INTO organization_members (id, organization_id, descope_user_id, email, role, status)
		VALUES ('m-ada','org-1','${ADMIN}','ada@example.test','admin','active'),
		       ('m-robin','org-1','${OWNER}','robin@example.test','member','active'),
		       ('m-kai','org-1','${OTHER}','kai@example.test','member','active');
		INSERT INTO tedis (id, organization_id, owner_user_id, name, slug)
		VALUES ('${TEDI}','org-1','${OWNER}','Scout','scout'),
		       ('${FOREIGN_TEDI}','org-2','${OWNER}','Elsewhere','elsewhere');
	`);
	workspaceOutputFixture(db);
	const env = {
		ENVIRONMENT: "test",
		API_URL: "https://api.tedix.test",
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
	} as CloudflareEnv;

	const person = (sub: string) =>
		createRouterClient(osWorkspacesContractRouter, {
			interceptors: [workspaceTestRequest],
			context: {
				authType: "user",
				db,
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
		}).workspaces;
	const owner = person(OWNER);
	const { workspace } = await owner.create({
		name: "Robin's notes",
		visibility: "private",
	});
	return {
		admin: person(ADMIN),
		owner,
		other: person(OTHER),
		workspaceId: workspace.id,
	};
}

describe("memory policy", () => {
	it("inherits organization requirements and lets a workspace reset its overrides", async () => {
		const { admin, owner, workspaceId } = await setup();
		const { workspace: shared } = await admin.create({
			name: "Team notes",
			visibility: "org",
		});
		await expect(
			owner.saveMemoryPolicy({
				workspaceId,
				layer: "organization",
				expectedRevision: 0,
				overrides: { retentionDays: 10 },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await admin.saveMemoryPolicy({
			workspaceId: shared.id,
			layer: "organization",
			expectedRevision: 0,
			overrides: {
				learnFromRunReports: false,
				extraExclusions: ["Roadmap"],
			},
		});
		await owner.saveMemoryPolicy({
			workspaceId,
			layer: "workspace",
			expectedRevision: 0,
			overrides: {
				digestDays: 3,
				learnFromRunReports: true,
				extraExclusions: ["budget"],
			},
		});
		const view = await owner.readMemoryPolicy({ workspaceId });
		expect(view.effective).toMatchObject({
			digestDays: 3,
			learnFromRunReports: false,
			extraExclusions: ["roadmap", "budget"],
		});
		expect(view.layers).toMatchObject([
			{ layer: "organization", canEdit: false },
			{ layer: "workspace", canEdit: true },
		]);
		expect(
			(await admin.readMemoryPolicy({ workspaceId: shared.id })).effective,
		).toMatchObject({
			digestDays: view.defaults.digestDays,
			extraExclusions: ["roadmap"],
		});

		await owner.saveMemoryPolicy({
			workspaceId,
			layer: "workspace",
			expectedRevision: 1,
			overrides: {},
		});
		const reset = await owner.readMemoryPolicy({ workspaceId });
		expect(reset.effective.digestDays).toBe(view.defaults.digestDays);
		expect(reset.sources.digestDays).toEqual(["platform"]);
		expect(reset.layers[1]!.history.map((entry) => entry.revision)).toEqual([
			2, 1,
		]);
	});

	it("refuses a stale save, and rollback appends the earlier revision", async () => {
		const { owner, workspaceId } = await setup();
		const target = { workspaceId, layer: "workspace" as const };
		const first = await owner.saveMemoryPolicy({
			...target,
			expectedRevision: 0,
			overrides: { activeNoteLimit: 5 },
		});
		await owner.saveMemoryPolicy({
			...target,
			expectedRevision: 1,
			overrides: { activeNoteLimit: 12 },
		});
		await expect(
			owner.saveMemoryPolicy({
				...target,
				expectedRevision: 1,
				overrides: { activeNoteLimit: 20 },
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await owner.rollbackMemoryPolicy({
			...target,
			expectedRevision: 2,
			revisionId: first.revisionId,
		});
		const view = await owner.readMemoryPolicy({ workspaceId });
		expect(view.effective.activeNoteLimit).toBe(5);
		expect(view.layers[1]!.history).toMatchObject([
			{ revision: 3, rollbackOfRevisionId: first.revisionId },
			{ revision: 2 },
			{ revision: 1, revisionId: first.revisionId },
		]);
	});

	it("rejects invalid overrides and enforces workspace and tedi access", async () => {
		const { owner, other, admin, workspaceId } = await setup();
		for (const overrides of [
			{ extraExclusions: ["(.*)"] },
			{ minLessonChars: 200, maxLessonChars: 100 },
		]) {
			await expect(
				owner.saveMemoryPolicy({
					workspaceId,
					layer: "workspace",
					expectedRevision: 0,
					overrides,
				}),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		}
		await expect(other.readMemoryPolicy({ workspaceId })).rejects.toMatchObject(
			{ code: "FORBIDDEN" },
		);
		await expect(
			owner.readMemoryPolicy({ workspaceId, tediId: FOREIGN_TEDI }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });

		await owner.saveMemoryPolicy({
			workspaceId,
			layer: "tedi",
			tediId: TEDI,
			expectedRevision: 0,
			overrides: { retentionDays: 14 },
		});
		const withTedi = await owner.readMemoryPolicy({
			workspaceId,
			tediId: TEDI,
		});
		expect(withTedi.effective.retentionDays).toBe(14);
		expect(
			(await owner.readMemoryPolicy({ workspaceId })).effective.retentionDays,
		).toBe(withTedi.defaults.retentionDays);
		const { workspace: kaiSpace } = await other.create({
			name: "Kai's notes",
			visibility: "private",
		});
		await expect(
			other.saveMemoryPolicy({
				workspaceId: kaiSpace.id,
				layer: "tedi",
				tediId: TEDI,
				expectedRevision: 1,
				overrides: {},
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			admin.saveMemoryPolicy({
				workspaceId,
				layer: "workspace",
				expectedRevision: 0,
				overrides: {},
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});
