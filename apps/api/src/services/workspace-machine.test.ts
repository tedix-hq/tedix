import { DatabaseSync } from "node:sqlite";
import { dispatcherHealthReports } from "@tedix/db/schema/dispatcher-health";
import {
	machineDevices,
	machineToolCalls,
	machineToolPolls,
} from "@tedix/db/schema/machines";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import {
	osWorkspaceAccessEdges,
	osWorkspaceCollaborators,
	osWorkspaceEvents,
	osWorkspaceShareLinks,
} from "@tedix/db/schema/os-collaborators";
import { osWorkspaces } from "@tedix/db/schema/os-workspaces";
import { tedis } from "@tedix/db/schema/tedis";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { expect, it, onTestFinished } from "vite-plus/test";
import { COMPUTER_ACCESS_OFF } from "@tedix/api-contract/schemas/workspace-agent-access";
import {
	MACHINE_COMMAND_ANSWER_WINDOW_MS,
	MACHINE_TOOL_CALL_CLAIM_WINDOW_MS,
} from "@tedix/api-contract/schemas/machine-constants";
import { coreDb } from "@tedix/db/core-store/scope";
import { installOrganizationLogFixture } from "../../test/organization-log-fixture";
import {
	readStoredMachineToolInput,
	runMachineClaimRound,
} from "./machine-claim-round";
import { useWorkspaceMachine } from "./workspace-machine";

function setup() {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec("PRAGMA foreign_keys = OFF;");
	sqlite.exec(
		schemaDdl(
			tedis,
			osWorkspaces,
			osWorkspaceCollaborators,
			osWorkspaceAccessEdges,
			osWorkspaceShareLinks,
			osWorkspaceEvents,
			organizationMembers,
			dispatcherHealthReports,
			machineToolCalls,
			machineToolPolls,
			machineDevices,
		),
	);
	const now = new Date().toISOString();
	sqlite.exec(`
		INSERT INTO organization_members (id, organization_id, descope_user_id, user_id, email, role, status)
		VALUES ('m-robin','org-1','member-robin','robin','robin@example.test','member','active');
		INSERT INTO tedis (id, organization_id, name, slug, display_name, status, scope)
		VALUES ('tedi-research', 'org-1', 'research', 'research', 'Research Tedi', 'active', 'organization');
		INSERT INTO os_workspaces (id, organization_id, name, visibility, owner_user_id, created_by_kind, created_by_id, created_at, updated_at)
		VALUES ('ws-private', 'org-1', 'Private', 'private', 'member-robin', 'user', 'member-robin', '2026-11-01', '2026-11-01');
		INSERT INTO os_workspaces (id, organization_id, name, visibility, owner_user_id, created_by_kind, created_by_id, created_at, updated_at)
		VALUES ('ws-team', 'org-1', 'Team', 'org', NULL, 'user', 'member-robin', '2026-11-01', '2026-11-01');
		INSERT INTO dispatcher_health_reports (org_id, reporter_id, executor, lane, running, observed_at, reported_at, machine_name, machine_tools, reported_by)
		VALUES
			('org-1', 'reporter-1', 'codex', 'codex', 1, '${now}', '${now}', 'Studio', '["read_file"]', 'user:robin'),
			('org-1', 'reporter-2', 'codex', 'codex', 1, '${now}', '${now}', 'Desk', '["read_file"]', 'user:kai'),
			('org-1', 'reporter-3', 'codex', 'codex', 1, '${now}', '${now}', 'Lab', '["read_file"]', NULL);
	`);
	return { sqlite, env: { DB: createD1Facade(sqlite) } as CloudflareEnv };
}

it("queues a scoped follow-up read as the original tedi and refuses it once shared", async () => {
	const { sqlite, env } = setup();
	const acting = {
		organizationId: "org-1",
		workspaceId: "ws-private",
		userId: "member-robin",
		tediId: "tedi-research",
	};

	const queued = await useWorkspaceMachine(env, {
		...acting,
		op: "call",
		privateRead: true,
		call: {
			machine: "studio",
			tool: "read_file",
			input: { path: "README.md" },
		},
	});
	expect(queued).toMatchObject({ status: "queued", callStatus: "pending" });
	if (queued.status !== "queued") return;
	expect(
		sqlite
			.prepare(
				"SELECT requested_by_type AS type, requested_by_id AS id FROM machine_tool_calls WHERE id = ?",
			)
			.get(queued.callId),
	).toEqual({ type: "tedi", id: "tedi-research" });
	expect(
		await useWorkspaceMachine(env, {
			...acting,
			op: "read",
			privateRead: true,
			callId: queued.callId,
		}),
	).toMatchObject({
		status: "call",
		call: { machine: "Studio", tool: "read_file", status: "pending" },
	});
	sqlite.exec(
		"UPDATE os_workspaces SET visibility = 'org', machine_access = 1 WHERE id = 'ws-private'",
	);
	expect(
		await useWorkspaceMachine(env, {
			...acting,
			op: "read",
			privateRead: true,
			callId: queued.callId,
		}),
	).toMatchObject({
		status: "refused",
		message: expect.stringContaining("private workspace"),
	});
	expect(
		await useWorkspaceMachine(env, {
			...acting,
			op: "call",
			privateRead: true,
			call: {
				machine: "Studio",
				tool: "read_file",
				input: { path: "README.md" },
			},
		}),
	).toMatchObject({
		status: "refused",
		message: expect.stringContaining("private workspace"),
	});
	// A person without build access to the workspace is refused before any machine rule.
	expect(
		await useWorkspaceMachine(env, {
			...acting,
			userId: "member-other",
			op: "list",
		}),
	).toMatchObject({ status: "refused" });
});

it("uses only the sender's own computer where other people can open the workspace", async () => {
	const { sqlite, env } = setup();
	const acting = {
		organizationId: "org-1",
		workspaceId: "ws-team",
		userId: "member-robin",
	};
	const call = (machine: string) =>
		useWorkspaceMachine(env, {
			...acting,
			op: "call",
			call: { machine, tool: "read_file", input: { path: "README.md" } },
		});
	// Off until someone who can edit the workspace switches it on.
	expect(await call("Studio")).toEqual({
		status: "refused",
		message: COMPUTER_ACCESS_OFF,
	});
	sqlite.exec(
		"UPDATE os_workspaces SET machine_access = 1 WHERE id = 'ws-team'",
	);
	const listed = await useWorkspaceMachine(env, { ...acting, op: "list" });
	expect(
		listed.status === "machines" && listed.machines.map((m) => m.machineName),
	).toEqual(["Studio"]);
	expect(await call("Desk")).toMatchObject({
		status: "refused",
		message: expect.stringContaining("another person's computer"),
	});
	expect(await call("Lab")).toMatchObject({
		status: "refused",
		message: expect.stringContaining("does not know whose computer"),
	});
	expect(await call("Studio")).toMatchObject({ status: "queued" });
});

it("projects a background command event only for its exact Workspace chat origin", async () => {
	const { sqlite, env } = setup();
	installOrganizationLogFixture();
	sqlite.exec(`
		UPDATE dispatcher_health_reports SET machine_tools = '["run_command","read_command_output","stop_command"]' WHERE reporter_id = 'reporter-1';
		UPDATE os_workspaces SET machine_access = 1;
		INSERT INTO organization_members (id, organization_id, descope_user_id, user_id, email, role, status)
		VALUES ('m-kai','org-1','member-kai','kai','kai@example.test','owner','active');
	`);
	const origin = {
		organizationId: "org-1",
		workspaceId: "ws-team",
		userId: "member-robin",
		tediId: "tedi-research",
		conversationId: "chat-a",
		sourceTurnId: "turn-a",
	};
	const queued = await useWorkspaceMachine(env, {
		...origin,
		op: "call",
		discovery: true,
		call: {
			machine: "Studio",
			tool: "run_command",
			input: {
				command: "example-cli --help",
				background: true,
				folder: "docs",
			},
			replyConversationId: "home:must-not-wake",
		},
	});
	if (queued.status !== "queued") throw new Error(JSON.stringify(queued));
	const { callId } = queued;
	const row = sqlite
		.prepare("SELECT input FROM machine_tool_calls WHERE id = ?")
		.get(callId) as { input: string };
	expect(readStoredMachineToolInput(row.input)).toMatchObject({
		input: { command: "example-cli --help", background: true, folder: "docs" },
		workspaceCommandOrigin: expect.any(String),
	});
	expect(readStoredMachineToolInput(row.input)).not.toHaveProperty(
		"replyConversationId",
	);
	expect(readStoredMachineToolInput(row.input)).not.toHaveProperty(
		"commandSession",
	);
	expect(readStoredMachineToolInput(row.input).input).not.toHaveProperty(
		"workspaceCommandOrigin",
	);
	const poll = (overrides: Partial<typeof origin> = {}) =>
		useWorkspaceMachine(env, {
			...origin,
			...overrides,
			callId,
			op: "pollCommandEnded",
		});
	expect(await poll()).toEqual({ status: "commandEvent", terminal: null });
	sqlite
		.prepare(
			"UPDATE machine_tool_calls SET status = 'done', result = ?, finished_at = ? WHERE id = ?",
		)
		.run("Exit code 0\nexample output", new Date().toISOString(), callId);
	const ended = await poll();
	expect(ended).toMatchObject({
		status: "commandEvent",
		terminal: {
			event: {
				eventId: `evt_machine_command_${callId}`,
				data: { organization_id: "org-1", call_id: callId, status: "done" },
			},
			call: { result: "Exit code 0\nexample output" },
		},
	});
	expect(await poll()).toEqual(ended);
	for (const override of [
		{ conversationId: "chat-b" },
		{ sourceTurnId: "turn-b" },
		{ workspaceId: "ws-private" },
		{ userId: "member-kai" },
		{ organizationId: "org-other" },
	])
		expect(await poll(override)).toMatchObject({ status: "refused" });
});

function recoverySetup() {
	const { sqlite, env } = setup();
	installOrganizationLogFixture();
	sqlite.exec(`
		UPDATE dispatcher_health_reports SET machine_tools = '["run_command","read_command_output","stop_command"]' WHERE reporter_id = 'reporter-1';
		UPDATE os_workspaces SET machine_access = 1;
		INSERT INTO machine_devices (id, org_id, name, name_key, key_hash, owner_account, linked_by_user_id, linked_at)
		VALUES ('studio-device', 'org-1', 'Studio', 'studio', lower(hex(zeroblob(32))), 'user:robin', 'robin', '2026-11-01');
	`);
	const origin = {
		organizationId: "org-1",
		workspaceId: "ws-private",
		userId: "member-robin",
		conversationId: "chat-a",
		sourceTurnId: "turn-a",
	};
	const submit = (command = "uptime", retryOnReconnect = true) =>
		useWorkspaceMachine(env, {
			...origin,
			op: "call",
			retryOnReconnect: retryOnReconnect ? true : undefined,
			call: {
				machine: "Studio",
				tool: "run_command",
				input: { command, background: true },
			},
		});
	const queue = async () => {
		const queued = await submit();
		if (queued.status !== "queued") throw new Error(JSON.stringify(queued));
		return queued.callId;
	};
	const expire = (callId: string, age = 10_000) => {
		const firstExpiry = Date.now() - age;
		sqlite
			.prepare(
				"UPDATE machine_tool_calls SET created_at = ?, expires_at = ? WHERE id = ?",
			)
			.run(
				new Date(firstExpiry - MACHINE_TOOL_CALL_CLAIM_WINDOW_MS).toISOString(),
				new Date(firstExpiry).toISOString(),
				callId,
			);
	};
	const poll = (callId: string, allowRecovery = true) =>
		useWorkspaceMachine(env, {
			...origin,
			op: "pollCommandEnded",
			callId,
			allowRecovery: allowRecovery ? true : undefined,
		});
	const reconnect = () =>
		sqlite
			.prepare("UPDATE machine_devices SET last_seen_at = ?")
			.run(new Date().toISOString());
	const round = (
		deviceId: string,
		results?: Parameters<typeof runMachineClaimRound>[1]["results"],
	) =>
		runMachineClaimRound(coreDb(env), {
			orgId: "org-1",
			machineName: "Studio",
			reporterId: "reporter-1",
			reporterAccount: "user:robin",
			deviceId,
			limit: 10,
			results,
		});
	const stop = (callId: string) =>
		useWorkspaceMachine(env, {
			...origin,
			op: "call",
			call: { machine: "Studio", tool: "stop_command", input: { callId } },
		});
	return { sqlite, submit, queue, expire, poll, reconnect, round, stop };
}

it("recovers one never-claimed read on its linked device and reports only the original call's result", async () => {
	const { sqlite, queue, expire, poll, reconnect, round } = recoverySetup();
	const callId = await queue();
	expire(callId);
	expect(await poll(callId)).toEqual({
		status: "commandEvent",
		terminal: null,
	});
	expect(
		sqlite.prepare("SELECT status, claimed_at FROM machine_tool_calls").get(),
	).toEqual({
		status: "expired",
		claimed_at: null,
	});
	reconnect();
	expect(await Promise.all([poll(callId), poll(callId)])).toEqual([
		{ status: "commandEvent", terminal: null },
		{ status: "commandEvent", terminal: null },
	]);
	expect(await round("replacement-device")).toEqual([]);
	expect(await round("studio-device")).toMatchObject([
		{ callId, input: { command: "uptime", background: true } },
	]);
	expect(
		await round("studio-device", [{ callId, ok: true, result: "Up 1 minute" }]),
	).toEqual([]);
	const ended = await poll(callId);
	expect(ended).toMatchObject({
		status: "commandEvent",
		terminal: {
			event: {
				eventId: `evt_machine_command_${callId}`,
				data: { call_id: callId, status: "done" },
			},
			call: { callId, result: "Up 1 minute" },
		},
	});
	expect(await poll(callId)).toEqual(ended);
	expect(
		sqlite.prepare("SELECT count(*) AS n FROM machine_tool_calls").get(),
	).toEqual({ n: 1 });
});

it.each([
	"stopped",
	"cancelled source",
	"denied",
	"claimed",
	"uncertain",
	"deadline",
	"second expiry",
] as const)("does not recover after %s", async (scenario) => {
	const { sqlite, queue, expire, poll, reconnect, round, stop } =
		recoverySetup();
	const callId = await queue();
	if (scenario === "claimed" || scenario === "uncertain") {
		expect(await round("studio-device")).toHaveLength(1);
		if (scenario === "uncertain")
			sqlite
				.prepare("UPDATE machine_tool_calls SET claimed_at = ? WHERE id = ?")
				.run(
					new Date(
						Date.now() - MACHINE_COMMAND_ANSWER_WINDOW_MS - 1_000,
					).toISOString(),
					callId,
				);
	}
	expire(
		callId,
		scenario === "deadline" ? 3 * MACHINE_TOOL_CALL_CLAIM_WINDOW_MS : undefined,
	);
	reconnect();
	if (scenario === "denied")
		sqlite.exec("UPDATE os_workspaces SET machine_access = 0");
	if (scenario === "stopped")
		expect(await stop(callId)).toMatchObject({ callId, callStatus: "done" });
	if (scenario === "second expiry") {
		expect(await poll(callId)).toMatchObject({ terminal: null });
		sqlite
			.prepare("UPDATE machine_tool_calls SET expires_at = ? WHERE id = ?")
			.run(new Date(Date.now() - 1_000).toISOString(), callId);
	}
	const result = await poll(callId, scenario !== "cancelled source");
	switch (scenario) {
		case "denied":
			expect(result).toMatchObject({ status: "refused" });
			break;
		case "claimed":
			expect(result).toMatchObject({ status: "commandEvent", terminal: null });
			break;
		default:
			expect(result).toMatchObject({
				status: "commandEvent",
				terminal: {
					call: {
						status:
							scenario === "stopped"
								? "done"
								: scenario === "uncertain"
									? "failed"
									: "expired",
					},
				},
			});
	}
	expect(await round("studio-device")).toEqual([]);
});

it("refuses retry for a non-eligible command instead of queuing it with recovery", async () => {
	const { sqlite, submit } = recoverySetup();
	expect(await submit("date > result.txt")).toMatchObject({
		status: "refused",
		message: expect.stringContaining("with no extra arguments or folder"),
	});
	expect(
		sqlite.prepare("SELECT count(*) AS n FROM machine_tool_calls").get(),
	).toEqual({ n: 0 });
});

it("gives the same link instructions for a missing link and a link under another account", async () => {
	const { sqlite, submit } = recoverySetup();
	sqlite.exec("UPDATE machine_devices SET owner_account = 'user:kai'");
	const differentAccount = await submit("date");
	expect(differentAccount).toEqual({
		status: "refused",
		message: expect.stringContaining("Settings → This Mac → Link this Mac"),
	});
	sqlite.exec("DELETE FROM machine_devices");
	expect(await submit("date")).toEqual(differentAccount);
	expect(sqlite.prepare("SELECT id FROM machine_tool_calls").all()).toEqual([]);
});

it("does not recover an eligible command without opt-in", async () => {
	const { submit, expire, poll, reconnect, round } = recoverySetup();
	const queued = await submit("uptime", false);
	if (queued.status !== "queued") throw new Error(JSON.stringify(queued));
	expire(queued.callId);
	reconnect();
	expect(await poll(queued.callId)).toMatchObject({
		terminal: { call: { status: "expired" } },
	});
	expect(await round("studio-device")).toEqual([]);
});
