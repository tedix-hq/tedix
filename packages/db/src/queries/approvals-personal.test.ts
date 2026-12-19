import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { getApprovalAnchor } from "@tedix/db/queries/owner-tool-approvals/lookup";
import { listApprovalRequests } from "@tedix/db/queries/approval-reads";

it("keeps another person's runtime approvals out of the personal Deck, even for an administrator", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES ('org','Example','example');
		INSERT INTO tedis (id,organization_id,name,slug,scope,owner_user_id) VALUES
			('luz-tedi','org','Luz','luz','personal','luz'),
			('river-tedi','org','River','river','personal','river'),
			('shared-tedi','org','Shared','shared','organization',NULL);
		INSERT INTO os_workspaces (id,organization_id,name,visibility,owner_user_id,created_by_kind,created_by_id) VALUES
			('river-space','org','River','private','river','user','river'),
			('luz-space','org','Luz','private','luz','user','luz');
		INSERT INTO kernel_conversations (id,organization_id,conversation_id,workspace_id,last_message_at) VALUES
			('private-chat','org','private-chat','river-space','2026-10-18T01:00:00Z'),
			('luz-chat','org','luz-chat','luz-space','2026-10-18T01:00:00Z');
		INSERT INTO kernel_conversation_grants (id,organization_id,conversation_id,grantee_descope_user_id,access) VALUES
			('river-grant','org','private-chat','river','write'),('luz-grant','org','luz-chat','luz','write');
		INSERT INTO kernel_runtime_runs (id,organization_id,conversation_id) VALUES ('private-run','org','private-chat');
	`);
	for (const [id, tediId, payload] of [
		["own", "luz-tedi", {}],
		["other", "river-tedi", {}],
		["shared", "shared-tedi", {}],
		["private-home", "shared-tedi", { homeConversationId: "private-chat" }],
		["private-run", "shared-tedi", { homeRunId: "private-run" }],
		["private-workspace", "shared-tedi", { workspaceId: "river-space" }],
		["own-chat", "shared-tedi", { homeConversationId: "luz-chat" }],
		["owner-approval", "shared-tedi", { approverUserId: "luz" }],
		["reviewer-approval", "shared-tedi", { approverUserId: "river" }],
	] as const)
		await engine.query(
			"INSERT INTO tedi_approval_requests(id,tedi_id,org_id,action_type,description,payload,created_at,expires_at) VALUES($1,$2,'org','custom',$3,$4,$5,$6)",
			[id, tediId, id, payload, "2026-10-18T01:00:00Z", "2026-10-19T01:00:00Z"],
		);
	expect(
		(
			await engine.query(
				"SELECT DISTINCT jsonb_typeof(payload) AS kind FROM tedi_approval_requests",
			)
		).rows,
	).toEqual([{ kind: "object" }]);
	try {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-10-18T12:00:00Z"));
		expect(await getApprovalAnchor(db, "org", "reviewer")).toEqual({
			id: "shared-tedi",
		});
		const first = await listApprovalRequests(db, {
			orgId: "org",
			viewerUserId: "luz",
			status: "pending",
			limit: 2,
		});
		const second = await listApprovalRequests(db, {
			orgId: "org",
			viewerUserId: "luz",
			status: "pending",
			limit: 2,
			offset: 2,
		});
		expect(first.total).toBe(4);
		expect(first.data.map((row) => row.id)).toEqual([
			"shared",
			"owner-approval",
		]);
		expect(second.data.map((row) => row.id)).toEqual(["own-chat", "own"]);
		expect(
			(
				await listApprovalRequests(db, {
					orgId: "foreign-org",
					viewerUserId: "luz",
				})
			).data,
		).toEqual([]);
		expect(
			(await listApprovalRequests(db, { viewerUserId: "luz" })).data,
		).toEqual([]);
		const inWorkspace = async (
			options: Parameters<typeof listApprovalRequests>[1],
		) =>
			(await listApprovalRequests(db, options)).data
				.map((row) => row.id)
				.sort();
		// A request belongs to a workspace by name or through its conversation.
		expect(
			await inWorkspace({ orgId: "org", workspaceId: "luz-space" }),
		).toEqual(["own-chat"]);
		expect(
			await inWorkspace({ orgId: "org", workspaceId: "river-space" }),
		).toEqual(["private-home", "private-run", "private-workspace"]);
		// Another person's private workspace stays empty for this viewer.
		expect(
			await inWorkspace({
				orgId: "org",
				viewerUserId: "luz",
				workspaceId: "river-space",
			}),
		).toEqual([]);
		// The same workspace id in another organization, or no organization.
		expect(
			await inWorkspace({ orgId: "foreign-org", workspaceId: "luz-space" }),
		).toEqual([]);
		expect(await inWorkspace({ workspaceId: "luz-space" })).toEqual([]);
	} finally {
		vi.useRealTimers();
	}
});
