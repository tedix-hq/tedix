import { beforeEach, describe, expect, test } from "vite-plus/test";
import type { WorkspaceScope } from "../src/env";
import {
	decideAsSender,
	fixtureSql,
	ofType,
	scriptTool,
	seedCore,
	seedWorkspaceApprovalPreference,
	type Stub,
} from "./storage-fence-setup";
import { newWorkspace } from "./workspace-do-suite";

beforeEach(seedCore);

const TARGET = "00000000-0000-4000-8000-00000000000a";
const PROJECT = "00000000-0000-4000-8000-00000000000b";

// The workspace agent and a tedi picked in the chat are checked separately.
describe.each([
	["the workspace agent", undefined],
	["a named tedi", "tedi1"],
])("workspace controls for %s", (_, tediId) => {
	const setup = async () => {
		const fixture = await newWorkspace("private");
		await fixtureSql(
			"UPDATE tedis SET status = 'active' WHERE id = 'tedi1'",
		).run();
		await seedWorkspaceApprovalPreference(fixture.ws, "auto");
		return fixture;
	};
	const run = async (
		ws: Stub,
		own: WorkspaceScope,
		call: string,
		sender: Partial<Parameters<Stub["sendTurn"]>[1]> = {},
	) => {
		await scriptTool(
			ws,
			own,
			`export default async (env) => env.workspaces.${call}.then(() => "applied", e => e.message)`,
			"Done.",
		);
		const { turnId, conversationId } = await ws.sendTurn(own, {
			actorId: "u1",
			actorKind: "user",
			text: "Go ahead.",
			...(tediId ? { tediId } : {}),
			...sender,
		});
		await ws.awaitTurn(own, turnId, 20_000);
		const events = await ws.readEvents(own, { conversationId });
		return {
			held: ofType(events, "approval.requested"),
			applied: ofType(events, "step.finished").some(
				(step) => step.result === 'return value:\n"applied"',
			),
		};
	};
	const actions = async (ws: Stub, own: WorkspaceScope) =>
		(await ws.readManagementCalls(own)).map((call) => call.action);

	test("a change runs as the person who sent the message", async () => {
		const { own, ws } = await setup();
		const created = await run(ws, own, `create({ name: "Launch plan" })`);
		expect(created.held).toEqual([]);
		expect(created.applied).toBe(true);
		expect(await ws.readManagementCalls(own)).toEqual([
			expect.objectContaining({
				...own,
				userId: "u1",
				action: {
					method: "create",
					name: "Launch plan",
					visibility: "private",
				},
			}),
		]);
	});

	test("archiving, unlinking and an organization-wide workspace wait for the sender", async () => {
		const { own, ws } = await setup();
		for (const call of [
			`archive({ workspaceId: "${TARGET}" })`,
			`unlinkProject({ workspaceId: "${TARGET}", projectId: "${PROJECT}" })`,
			`create({ name: "Everyone", visibility: "org" })`,
			`update({ workspaceId: "${TARGET}", visibility: "org" })`,
		])
			expect((await run(ws, own, call)).held).toHaveLength(1);
		// Only the names for the three cards were read; nothing changed.
		expect(await actions(ws, own)).toEqual([
			{ method: "get", workspaceId: TARGET },
			{ method: "get", workspaceId: TARGET },
			{ method: "get", workspaceId: TARGET },
		]);
	});

	test("only the person who asked can approve, and approval runs the change", async () => {
		const { own, ws } = await setup();
		const { held } = await run(
			ws,
			own,
			`archive({ workspaceId: "${TARGET}" })`,
		);
		const [card] = held;
		expect(card?.target).toEqual({ id: TARGET, title: "Launch plan" });
		const { approvalId } = card!;
		await fixtureSql(
			"INSERT INTO organization_members (id, organization_id, user_id, email, role, status, kind) VALUES ('fixture-u2', ?, 'u2', 'u2@example.test', 'admin', 'active', 'human') ON CONFLICT DO NOTHING",
			own.organizationId,
		).run();
		expect(
			await ws.decideApproval(own, {
				approvalId,
				decision: "approve",
				by: "u2",
			}),
		).toMatchObject({ applied: false });
		expect(await actions(ws, own)).not.toContainEqual(
			expect.objectContaining({ method: "archive" }),
		);
		await decideAsSender(ws, own, approvalId);
		expect(await actions(ws, own)).toContainEqual({
			method: "archive",
			workspaceId: TARGET,
		});
	});

	test("ownership and sharing rules are refused before anything runs", async () => {
		const { own, ws } = await setup();
		for (const call of [
			`update({ workspaceId: "${TARGET}", name: "Plan", ownerUserId: "u2" })`,
			`update({ workspaceId: "${TARGET}", name: "Plan", sharingPolicy: "admins" })`,
		]) {
			const refused = await run(ws, own, call);
			expect(refused.held).toEqual([]);
			expect(refused.applied).toBe(false);
		}
		expect(await actions(ws, own)).toEqual([]);
	});

	test("a message an app sent cannot use them", async () => {
		const { own, ws } = await setup();
		const refused = await run(ws, own, `list()`, { fromAppId: "notes" });
		expect(refused.applied).toBe(false);
		expect(await actions(ws, own)).toEqual([]);
	});
});
