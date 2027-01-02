import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { createRouterClient } from "@orpc/server";
import { expect, it } from "vite-plus/test";
import { COMPUTER_ACCESS_OFF } from "@tedix/api-contract/schemas/workspace-agent-access";
import {
	MACHINE_COMMAND_ANSWER_WINDOW_MS,
	MACHINE_TOOL_CALL_CLAIM_WINDOW_MS,
} from "@tedix/api-contract/schemas/machine-constants";
import { coreDb, withCoreStore } from "@tedix/db/core-store/scope";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import { installOrganizationLogFixture } from "../../test/organization-log-fixture";
import { createOrganizationMachineFixture } from "../../test/organization-machine-fixture";
import {
	readStoredMachineToolInput,
	runMachineClaimRound,
} from "./machine-claim-round";
import { terminalsToClose } from "./machine-terminals";
import type { BaseContext } from "../rpc/orpc";
import { machinesContractRouter } from "../rpc/routers/machines";
import { browserChatKey } from "./browser-chat-key";
import { verifyMachineConnectionTicket } from "./machine-connections";
import { useWorkspaceMachine } from "./workspace-machine";

async function setup() {
	const { db, engine, url } = await migratedCoreFixture();
	await seedCoreOrganizations(db, "org-1");
	const machines = createOrganizationMachineFixture();
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
		WORKSPACE_RUNTIME: machines.runtime,
	} as unknown as CloudflareEnv;
	const sql = async (query: string, params?: unknown[]) =>
		(await engine.query(query, params)).rows;
	/** Reads or edits the calls in the organization's own store. */
	const calls = (query: string, params: string[] = []) =>
		machines.query("org-1", query, params);
	const use = (input: unknown) =>
		withCoreStore(env, () => useWorkspaceMachine(env, input));
	const now = new Date().toISOString();
	await engine.exec(`
		INSERT INTO organization_members (id, organization_id, user_id, email, role, status)
		VALUES
			('m-robin','org-1','robin','robin@example.test','member','active'),
			('m-kai','org-1','kai','kai@example.test','owner','active');
		${signInIdentities({ robin: "member-robin", kai: "member-kai" })}
		INSERT INTO tedis (id, organization_id, name, slug, display_name, status, scope)
		VALUES ('tedi-research', 'org-1', 'research', 'research', 'Research Tedi', 'active', 'organization');
		INSERT INTO os_workspaces (id, organization_id, name, visibility, owner_user_id, created_by_kind, created_by_id, created_at, updated_at)
		VALUES ('ws-private', 'org-1', 'Private', 'private', 'member-robin', 'user', 'member-robin', '2026-11-01', '2026-11-01');
		INSERT INTO os_workspaces (id, organization_id, name, visibility, owner_user_id, created_by_kind, created_by_id, created_at, updated_at)
		VALUES ('ws-team', 'org-1', 'Team', 'org', NULL, 'user', 'member-robin', '2026-11-01', '2026-11-01');
		INSERT INTO dispatcher_health_reports (org_id, reporter_id, executor, lane, running, observed_at, reported_at, machine_name, machine_tools, reported_by)
		VALUES
			('org-1', 'reporter-1', 'codex', 'codex', true, '${now}', '${now}', 'Studio', '["read_file"]', 'user:robin'),
			('org-1', 'reporter-2', 'codex', 'codex', true, '${now}', '${now}', 'Desk', '["read_file"]', 'user:kai'),
			('org-1', 'reporter-3', 'codex', 'codex', true, '${now}', '${now}', 'Lab', '["read_file"]', NULL);
	`);
	return { engine, sql, calls, env, use };
}

it("queues a scoped follow-up read as the original tedi and refuses it once shared", async () => {
	const { engine, calls, use } = await setup();
	const acting = {
		organizationId: "org-1",
		workspaceId: "ws-private",
		userId: "member-robin",
		tediId: "tedi-research",
	};

	const call = () =>
		use({
			...acting,
			op: "call",
			privateRead: true,
			call: {
				machine: "studio",
				tool: "read_file",
				input: { path: "README.md" },
			},
		});
	const queued = await call();
	if (queued.status !== "queued") throw new Error(JSON.stringify(queued));
	expect(
		calls(
			"SELECT requested_by_type AS type, requested_by_id AS id FROM machine_tool_calls WHERE id = ?",
			[queued.callId],
		),
	).toEqual([{ type: "tedi", id: "tedi-research" }]);
	const read = () =>
		use({
			...acting,
			op: "read",
			privateRead: true,
			callId: queued.callId,
		});
	expect(await read()).toMatchObject({
		status: "call",
		call: { callId: queued.callId, status: "pending" },
	});
	expect(
		await use({
			...acting,
			userId: "member-kai",
			op: "list",
		}),
	).toMatchObject({
		status: "refused",
		message: expect.stringContaining("need build access"),
	});
	await engine.exec(
		"UPDATE os_workspaces SET visibility = 'org', machine_access = true WHERE id = 'ws-private'",
	);
	for (const attempt of [read, call]) {
		expect(await attempt()).toMatchObject({
			status: "refused",
			message: expect.stringContaining("private workspace"),
		});
	}
	expect(
		await use({
			...acting,
			userId: "member-other",
			op: "list",
		}),
	).toMatchObject({
		status: "refused",
		message: expect.stringContaining("active organization membership"),
	});
});

it("uses only the sender's own computer where other people can open the workspace", async () => {
	const { engine, use } = await setup();
	const acting = {
		organizationId: "org-1",
		workspaceId: "ws-team",
		userId: "member-robin",
	};
	const call = (machine: string) =>
		use({
			...acting,
			op: "call",
			call: { machine, tool: "read_file", input: { path: "README.md" } },
		});
	// Off until someone who can edit the workspace switches it on.
	expect(await call("Studio")).toEqual({
		status: "refused",
		message: COMPUTER_ACCESS_OFF,
	});
	await engine.exec(
		"UPDATE os_workspaces SET machine_access = true WHERE id = 'ws-team'",
	);
	const listed = await use({ ...acting, op: "list" });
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

async function commandSetup(workspaceId: string) {
	const { engine, sql, calls, env, use } = await setup();
	installOrganizationLogFixture();
	await engine.exec(`
		UPDATE dispatcher_health_reports SET machine_tools = '["run_command","read_command_output","stop_command"]' WHERE reporter_id = 'reporter-1';
		UPDATE os_workspaces SET machine_access = true;
	`);
	const origin = {
		organizationId: "org-1",
		workspaceId,
		userId: "member-robin",
		conversationId: "chat-a",
		sourceTurnId: "turn-a",
	};
	return { engine, sql, calls, env, use, origin };
}

it("projects a background command event only for its exact Workspace chat origin", async () => {
	const { calls, use, origin } = await commandSetup("ws-team");
	const acting = { ...origin, tediId: "tedi-research" };
	const input = {
		command: "example-cli --help",
		background: true,
		folder: "docs",
	};
	const queued = await use({
		...acting,
		op: "call",
		discovery: true,
		call: {
			machine: "Studio",
			tool: "run_command",
			input,
			replyConversationId: "home:must-not-wake",
		},
	});
	if (queued.status !== "queued") throw new Error(JSON.stringify(queued));
	const { callId } = queued;
	const [row] = calls("SELECT input FROM machine_tool_calls WHERE id = ?", [
		callId,
	]);
	const stored = readStoredMachineToolInput(row?.input as string);
	expect(stored.input).toEqual(input);
	expect(stored.replyConversationId).toBeUndefined();
	expect(stored.commandSession).toBeUndefined();
	const poll = (overrides: Partial<typeof acting> = {}) =>
		use({
			...acting,
			...overrides,
			callId,
			op: "pollCommandEnded",
		});
	expect(await poll()).toEqual({ status: "commandEvent", terminal: null });
	calls(
		"UPDATE machine_tool_calls SET status = 'done', result = ?, finished_at = ? WHERE id = ?",
		["Exit code 0\nexample output", new Date().toISOString(), callId],
	);
	const ended = await poll();
	expect(ended).toMatchObject({
		status: "commandEvent",
		terminal: {
			event: {
				eventId: expect.any(String),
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

it("reads a checkout only from the chat and turn that queued it and while computer access is enabled", async () => {
	const { sql, use, origin } = await commandSetup("ws-private");
	await sql(
		`UPDATE dispatcher_health_reports SET machine_tools = '["open_workspace"]' WHERE reporter_id = 'reporter-1'`,
	);
	const queued = await use({
		...origin,
		op: "call",
		call: {
			machine: "Studio",
			tool: "open_workspace",
			input: { name: "review" },
		},
	});
	if (queued.status !== "queued") throw new Error(JSON.stringify(queued));
	const read = (overrides: Partial<typeof origin> = {}) =>
		use({ ...origin, ...overrides, op: "readCheckout", callId: queued.callId });
	expect(await read()).toMatchObject({
		status: "call",
		call: { tool: "open_workspace", status: "pending" },
	});
	expect(await read({ conversationId: "chat-b" })).toMatchObject({
		status: "refused",
	});
	expect(await read({ sourceTurnId: "turn-b" })).toMatchObject({
		status: "refused",
	});
	expect(
		await use({ ...origin, op: "pollCommandEnded", callId: queued.callId }),
	).toMatchObject({
		status: "refused",
	});
	await sql("UPDATE os_workspaces SET machine_access = false WHERE id = $1", [
		origin.workspaceId,
	]);
	expect(await read()).toEqual({
		status: "refused",
		message: COMPUTER_ACCESS_OFF,
	});
});

async function recoverySetup() {
	const { engine, sql, calls, env, use, origin } =
		await commandSetup("ws-private");
	await engine.exec(`
		INSERT INTO machine_devices (id, org_id, name, name_key, key_hash, owner_account, linked_by_user_id, linked_at)
		VALUES ('studio-device', 'org-1', 'Studio', 'studio', repeat('0', 64), 'user:robin', 'robin', '2026-11-01');
	`);
	const submit = (command: string, retryOnReconnect = true) =>
		use({
			...origin,
			op: "call",
			retryOnReconnect: retryOnReconnect ? true : undefined,
			call: {
				machine: "Studio",
				tool: "run_command",
				input: { command, background: true },
			},
		});
	const queue = async (retryOnReconnect = true) => {
		const queued = await submit("uptime", retryOnReconnect);
		if (queued.status !== "queued") throw new Error(JSON.stringify(queued));
		return queued.callId;
	};
	const expire = (callId: string, age = 10_000) => {
		const firstExpiry = Date.now() - age;
		return calls(
			"UPDATE machine_tool_calls SET created_at = ?, expires_at = ? WHERE id = ?",
			[
				new Date(firstExpiry - MACHINE_TOOL_CALL_CLAIM_WINDOW_MS).toISOString(),
				new Date(firstExpiry).toISOString(),
				callId,
			],
		);
	};
	const poll = (callId: string, allowRecovery = true) =>
		use({
			...origin,
			op: "pollCommandEnded",
			callId,
			allowRecovery: allowRecovery ? true : undefined,
		});
	const reconnect = () =>
		sql("UPDATE machine_devices SET last_seen_at = $1", [
			new Date().toISOString(),
		]);
	const round = (
		deviceId: string,
		results?: Parameters<typeof runMachineClaimRound>[1]["results"],
	) =>
		withCoreStore(env, () =>
			runMachineClaimRound(
				coreDb(env),
				{
					orgId: "org-1",
					machineName: "Studio",
					reporterId: "reporter-1",
					reporterAccount: "user:robin",
					deviceId,
					limit: 10,
					results,
				},
				{ bindings: env },
			),
		);
	const stop = (callId: string) =>
		use({
			...origin,
			op: "call",
			call: { machine: "Studio", tool: "stop_command", input: { callId } },
		});
	return {
		engine,
		sql,
		calls,
		submit,
		queue,
		expire,
		poll,
		reconnect,
		round,
		stop,
	};
}

it("recovers date once when the linked Mac advertises commands again after the claim window", async () => {
	const { sql, calls, submit, expire, poll, reconnect, round } =
		await recoverySetup();
	const queued = await submit("date");
	if (queued.status !== "queued") throw new Error(JSON.stringify(queued));
	const { callId } = queued;
	const [stored] = calls("SELECT input FROM machine_tool_calls WHERE id = ?", [
		callId,
	]);
	expect(readStoredMachineToolInput(stored?.input as string)).toMatchObject({
		workspaceCommandRetryDevice: "studio-device",
	});
	const advertise = (tools: string[]) =>
		sql(
			"UPDATE dispatcher_health_reports SET machine_tools = $1 WHERE reporter_id = 'reporter-1'",
			[JSON.stringify(tools)],
		);
	await advertise(["read_file"]);
	await expire(callId);
	expect(await poll(callId)).toEqual({
		status: "commandEvent",
		terminal: null,
	});
	expect(calls("SELECT status FROM machine_tool_calls")).toEqual([
		{ status: "expired" },
	]);
	await reconnect();
	expect(await poll(callId)).toEqual({
		status: "commandEvent",
		terminal: null,
	});
	expect(await round("studio-device")).toEqual([]);
	await advertise(["run_command", "read_command_output", "stop_command"]);
	expect(await Promise.all([poll(callId), poll(callId)])).toEqual([
		{ status: "commandEvent", terminal: null },
		{ status: "commandEvent", terminal: null },
	]);
	expect(await round("replacement-device")).toEqual([]);
	expect(await round("studio-device")).toMatchObject([
		{ callId, input: { command: "date", background: true } },
	]);
	expect(await round("studio-device")).toEqual([]);
	const result = "Exit code 0\nFri Dec 25 12:00:00 UTC 2026";
	expect(await round("studio-device", [{ callId, ok: true, result }])).toEqual(
		[],
	);
	expect(await poll(callId)).toMatchObject({
		terminal: { call: { callId, status: "done", result } },
	});
	expect(calls("SELECT id FROM machine_tool_calls")).toEqual([{ id: callId }]);
});

it.each([
	["stopped", "done"],
	["cancelled source", "expired"],
	["denied", "refused"],
	["claimed", null],
	["uncertain", "failed"],
	["deadline", "expired"],
	["second expiry", "expired"],
	["no opt-in", "expired"],
] as const)("does not recover after %s", async (scenario, expectedStatus) => {
	const { engine, calls, queue, expire, poll, reconnect, round, stop } =
		await recoverySetup();
	const callId = await queue(scenario !== "no opt-in");
	if (scenario === "claimed" || scenario === "uncertain") {
		expect(await round("studio-device")).toHaveLength(1);
		if (scenario === "uncertain")
			calls("UPDATE machine_tool_calls SET claimed_at = ? WHERE id = ?", [
				new Date(
					Date.now() - MACHINE_COMMAND_ANSWER_WINDOW_MS - 1_000,
				).toISOString(),
				callId,
			]);
	}
	await expire(
		callId,
		scenario === "deadline" ? 3 * MACHINE_TOOL_CALL_CLAIM_WINDOW_MS : undefined,
	);
	await reconnect();
	if (scenario === "denied")
		await engine.exec("UPDATE os_workspaces SET machine_access = false");
	if (scenario === "stopped")
		expect(await stop(callId)).toMatchObject({ callId, callStatus: "done" });
	if (scenario === "second expiry") {
		expect(await poll(callId)).toMatchObject({ terminal: null });
		calls("UPDATE machine_tool_calls SET expires_at = ? WHERE id = ?", [
			new Date(Date.now() - 1_000).toISOString(),
			callId,
		]);
	}
	const result = await poll(callId, scenario !== "cancelled source");
	if (expectedStatus === "refused") {
		expect(result).toMatchObject({ status: "refused" });
	} else {
		expect(result).toMatchObject({
			status: "commandEvent",
			terminal:
				expectedStatus === null ? null : { call: { status: expectedStatus } },
		});
	}
	expect(await round("studio-device")).toEqual([]);
});

it("refuses retry for a non-eligible command instead of queuing it with recovery", async () => {
	const { calls, submit } = await recoverySetup();
	expect(await submit("date > result.txt")).toMatchObject({
		status: "refused",
		message: expect.stringContaining("with no extra arguments or folder"),
	});
	expect(calls("SELECT id FROM machine_tool_calls")).toEqual([]);
});

it("gives the same link instructions for a missing link and a link under another account", async () => {
	const { engine, calls, submit } = await recoverySetup();
	await engine.exec("UPDATE machine_devices SET owner_account = 'user:kai'");
	const differentAccount = await submit("date");
	expect(differentAccount).toEqual({
		status: "refused",
		message: expect.stringContaining(
			"Settings → This Mac (This computer on Linux)",
		),
	});
	await engine.exec("DELETE FROM machine_devices");
	expect(await submit("date")).toEqual(differentAccount);
	expect(calls("SELECT id FROM machine_tool_calls")).toEqual([]);
});

it("keeps a terminal a tedi opened for one person from everyone else, and closes it when that person leaves", async () => {
	const { engine, sql, calls, env, use } = await setup();
	installOrganizationLogFixture();
	await engine.exec(`
		UPDATE dispatcher_health_reports SET machine_tools = '["terminal_open","terminal_read"]' WHERE reporter_id = 'reporter-1';
		INSERT INTO os_workspaces (id, organization_id, name, visibility, owner_user_id, created_by_kind, created_by_id, created_at, updated_at)
		VALUES ('ws-kai', 'org-1', 'Kai', 'private', 'member-kai', 'user', 'member-kai', '2026-11-01', '2026-11-01');
	`);
	const call = (
		tool: string,
		input: object,
		workspaceId = "ws-private",
		userId = "member-robin",
	) =>
		use({
			organizationId: "org-1",
			workspaceId,
			userId,
			tediId: "tedi-research",
			op: "call",
			call: { machine: "Studio", tool, input },
		});
	const opened = await call("terminal_open", {});
	if (opened.status !== "queued") throw new Error(JSON.stringify(opened));
	const terminal = opened.callId;
	calls("UPDATE machine_tool_calls SET status = 'done' WHERE id = ?", [
		terminal,
	]);
	expect(await call("terminal_read", { terminal })).toMatchObject({
		status: "queued",
	});
	expect(
		await call("terminal_read", { terminal }, "ws-kai", "member-kai"),
	).toMatchObject({
		status: "refused",
		message: expect.stringContaining("Terminal not found"),
	});

	const toClose = () =>
		withCoreStore(env, () =>
			terminalsToClose(
				{ db: coreDb(env), env },
				{ orgId: "org-1", machineName: "Studio", terminals: [terminal] },
			),
		);
	expect(await toClose()).toEqual([]);
	await sql(
		"UPDATE organization_members SET status = 'removed' WHERE user_id = 'robin'",
	);
	expect(await toClose()).toEqual([terminal]);
});

it("opens a terminal without a card only while a permission covers it, and says a restarting computer may come back", async () => {
	const { engine, sql, calls, use } = await setup();
	installOrganizationLogFixture();
	await engine.exec(`
		UPDATE dispatcher_health_reports SET machine_tools = '["read_file","terminal_open","terminal_write"]' WHERE reporter_id = 'reporter-1';
		INSERT INTO machine_tool_grants (id, org_id, machine_name, grantee_type, grantee_id, tool, folder, granted_by, created_at, expires_at)
		VALUES ('00000000-0000-4000-8000-0000000000e1', 'org-1', 'Studio', 'tedi', 'tedi-research', 'terminal_open', 'project', 'robin', '2026-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z');
	`);
	const ask = (
		op: "grantCovers" | "call",
		input: object,
		extra: object = {},
		tool = "terminal_open",
	) =>
		use({
			organizationId: "org-1",
			workspaceId: "ws-private",
			userId: "member-robin",
			tediId: "tedi-research",
			op,
			...extra,
			call: { machine: "studio", tool, input },
		});
	const covered = (value: boolean) => ({ status: "grant", covered: value });
	expect(await ask("grantCovers", { folder: "project" })).toEqual(
		covered(true),
	);
	expect(await ask("grantCovers", {})).toEqual(covered(false));
	expect(await ask("grantCovers", { folder: "other" })).toEqual(covered(false));
	expect(
		await ask("grantCovers", { folder: "project" }, { tediId: undefined }),
	).toEqual(covered(false));
	expect(
		await ask(
			"grantCovers",
			{ terminal: "00000000-0000-4000-8000-0000000000e2", text: "ls" },
			{},
			"terminal_write",
		),
	).toEqual(covered(false));

	const opened = await ask("call", { folder: "project" }, { underGrant: true });
	if (opened.status !== "queued") throw new Error(JSON.stringify(opened));
	const [row] = calls("SELECT input FROM machine_tool_calls WHERE id = ?", [
		opened.callId,
	]);
	expect(
		readStoredMachineToolInput((row as { input: string }).input),
	).toMatchObject({ terminalGranted: true, approvedMachineOwner: "robin" });

	// Revoked after the chat asked: nothing opens on the old answer.
	await sql(
		"UPDATE machine_tool_grants SET revoked_at = '2026-12-01T00:00:00.000Z'",
	);
	expect(
		await ask("call", { folder: "project" }, { underGrant: true }),
	).toMatchObject({
		status: "refused",
		message: expect.stringContaining("nothing was opened"),
	});
	expect(calls("SELECT id FROM machine_tool_calls")).toHaveLength(1);

	await sql(
		`UPDATE dispatcher_health_reports SET machine_tools = '["read_file"]' WHERE reporter_id = 'reporter-1'`,
	);
	expect(await ask("call", {})).toMatchObject({
		status: "refused",
		message: expect.stringContaining("try again in a minute"),
	});
});

it("gives a person the key only their chat's browser tab calls carry", async () => {
	const { sql, calls, env, use } = await setup();
	Object.assign(env, { SECRETS_MASTER_KEY: "test-key" });
	installOrganizationLogFixture(env);
	const workspaceId = "7b0f2f0e-5d0c-4d0e-9d50-0a4c8f6f2f11";
	await sql(
		`INSERT INTO os_workspaces (id, organization_id, name, visibility, owner_user_id, created_by_kind, created_by_id, default_tedi_id, created_at, updated_at)
		VALUES ($1, 'org-1', 'Mine', 'private', 'member-robin', 'user', 'member-robin', 'tedi-research', '2026-11-01', '2026-11-01')`,
		[workspaceId],
	);
	await sql(
		`UPDATE dispatcher_health_reports SET machine_tools = '["browser_tab"]' WHERE machine_name = 'Studio'`,
	);
	const read = (
		context: Partial<BaseContext>,
		input: {
			workspaceId?: string;
			conversationId: string;
			tediId: string | null;
		},
	) =>
		withCoreStore(env, () =>
			createRouterClient(machinesContractRouter, {
				context: {
					db: coreDb(env),
					env,
					authType: "user",
					organizationId: "org-1",
					user: { sub: "member-robin" },
					headers: new Headers(),
					...context,
				} as unknown as BaseContext,
			}).browserChat({ workspaceId, ...input }),
		);
	const queued = await use({
		organizationId: "org-1",
		workspaceId,
		userId: "member-robin",
		tediId: "tedi-research",
		op: "call",
		conversationId: "chat-1",
		browserMessageAt: 1_800_000_000_000,
		call: { machine: "studio", tool: "browser_tab", input: { action: "list" } },
	});
	if (queued.status !== "queued") throw new Error(JSON.stringify(queued));
	const [row] = calls("SELECT input FROM machine_tool_calls WHERE id = ?", [
		queued.callId,
	]);
	const stored = readStoredMachineToolInput(row?.input as string);
	expect(stored.browserMessageAt).toBe(1_800_000_000_000);
	expect(stored.browserAccess).toEqual({
		personId: "robin",
		tediName: "Research Tedi",
		workspaceId,
	});
	expect(stored.input).toEqual({ action: "list" });
	const { commandSession } = stored;

	const mine = { conversationId: "chat-1", tediId: null };
	expect(await read({}, mine)).toEqual({
		workspaceId,
		organization: "org-1",
		chat: commandSession,
		tedi: { id: "tedi-research", name: "Research Tedi" },
	});
	const other = await read({}, { ...mine, conversationId: "chat-2" });
	expect(other).toMatchObject({
		chat: expect.not.stringMatching(commandSession),
	});
	expect(await read({ user: { sub: "member-kai" } }, mine)).toBeNull();
	await sql(
		`INSERT INTO kernel_conversations (id, organization_id, conversation_id, last_message_at)
		VALUES ('test-home', 'org-1', 'home:os:fixture', '2026-11-01')`,
	);
	await sql(
		`INSERT INTO kernel_conversation_grants (id, organization_id, conversation_id, grantee_descope_user_id, access)
		VALUES ('test-home-owner', 'org-1', 'home:os:fixture', 'member-robin', 'owner')`,
	);
	const home = {
		workspaceId: undefined,
		conversationId: "home:os:fixture",
		tediId: "tedi-research",
	};
	expect(await read({}, home)).toMatchObject({
		organization: "org-1",
		chat: await browserChatKey(env, {
			orgId: "org-1",
			requester: { type: "tedi", id: "tedi-research" },
			personId: "robin",
			kind: "direct",
			chat: home.conversationId,
		}),
	});
	await expect(
		read({ user: { sub: "member-kai" } }, home),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	const named = {
		...mine,
		tediId: "tedi-research",
	};
	const collect = (chat: string, connectOnly?: true) =>
		withCoreStore(env, () =>
			createRouterClient(machinesContractRouter, {
				context: {
					db: coreDb(env),
					env,
					authType: "user",
					organizationId: "org-1",
					user: { sub: "member-robin" },
					headers: new Headers(),
				} as unknown as BaseContext,
			}).claimSharedBrowserCalls({
				machineName: "Studio",
				reporterId: "reporter-1",
				limit: 5,
				connectOnly,
				share: {
					chat,
					tedi: named.tediId,
					tabs: [crypto.randomUUID()],
				},
			}),
		);
	const expectDelivery = async (chat: string, callId: string) => {
		const delivery = await collect(chat);
		expect(delivery).toEqual({
			calls: [
				expect.objectContaining({
					callId,
					tool: "browser_tab",
					input: { action: "list" },
				}),
			],
		});
	};
	if (!commandSession) throw Error("Missing browser chat");
	Object.assign(env, {
		API_URL: "https://api.example.test",
		PLATFORM_SERVICE_TOKEN: "test-machine-connection-key",
		MACHINE_CONNECTIONS: {},
	});
	const { calls: prefetched, connection } = await collect(commandSession, true);
	expect(prefetched).toEqual([]);
	expect(connection?.url).toBe("wss://api.example.test/machines/connect");
	expect(
		await verifyMachineConnectionTicket(env, connection!.ticket),
	).toMatchObject({
		orgId: "org-1",
		machineName: "Studio",
		reporterId: "reporter-1",
		reporterAccount: "user:robin",
		sharedBrowser: { chat: commandSession, tedi: named.tediId },
	});
	Reflect.deleteProperty(env, "MACHINE_CONNECTIONS");
	await expectDelivery(commandSession, queued.callId);
	await sql("UPDATE os_workspaces SET machine_access = false WHERE id = $1", [
		workspaceId,
	]);
	const isolated = await read({}, mine);
	expect(isolated).toMatchObject({
		sharedOnly: true,
		chat: expect.not.stringMatching(commandSession),
	});
	expect(await read({}, named)).toEqual(isolated);
	const scope = {
		organizationId: "org-1",
		workspaceId,
		userId: "member-robin",
		browserConversation: "chat-1",
	};
	const list = {
		op: "call",
		conversationId: "chat-1",
		call: { machine: "Studio", tool: "browser_tab", input: { action: "list" } },
	};
	expect(await use({ ...scope, op: "list" })).toMatchObject({
		status: "machines",
		machines: [{ machineName: "Studio", machineTools: ["browser_tab"] }],
	});
	for (const tediId of [undefined, named.tediId]) {
		const actor = { ...scope, tediId };
		const result = await use({ ...actor, ...list });
		if (result.status !== "queued") throw Error(JSON.stringify(result));
		const [call] = calls("SELECT input FROM machine_tool_calls WHERE id = ?", [
			result.callId,
		]);
		expect(isolated).toMatchObject({
			chat: readStoredMachineToolInput(call?.input as string).commandSession,
		});
		if (!isolated) throw Error("Missing browser share");
		await expectDelivery(isolated.chat, result.callId);
		expect(
			await use({ ...actor, op: "read", callId: result.callId }),
		).toMatchObject({ status: "call" });
		expect(
			await use({
				...actor,
				browserConversation: "chat-2",
				op: "read",
				callId: result.callId,
			}),
		).toMatchObject({ status: "refused" });
	}
	for (const call of [
		{ ...list.call, machine: "Desk" },
		{ ...list.call, input: { action: "open", url: "https://example.org" } },
		{ ...list.call, tool: "read_file", input: { path: "README.md" } },
		{ ...list.call, tool: "run_command", input: { command: "pwd" } },
	])
		expect(await use({ ...scope, ...list, call })).toMatchObject({
			status: "refused",
		});
	expect(await read({ user: { sub: "member-kai" } }, named)).toBeNull();
	expect(await read({}, { ...named, tediId: "missing" })).toBeNull();
	await sql(
		"UPDATE os_workspaces SET visibility = 'org', machine_access = NULL WHERE id = $1",
		[workspaceId],
	);
	expect(await read({}, named)).toEqual(isolated);
	const open = {
		...list,
		browserMessageAt: 1_800_000_000_000,
		call: {
			...list.call,
			input: { action: "open", url: "https://example.org" },
		},
	};
	expect(
		await use({ ...scope, ...open, call: { ...open.call, machine: "Desk" } }),
	).toMatchObject({ status: "refused" });
	const opened = await use({ ...scope, ...open });
	if (opened.status !== "queued") throw Error(JSON.stringify(opened));
	const automation = {
		...scope,
		...open,
		browserMessageAt: undefined,
		browserAutomation: true as const,
	};
	expect(
		await use({
			...automation,
			call: {
				...open.call,
				input: {
					action: "click",
					tab: crypto.randomUUID(),
					target: crypto.randomUUID(),
				},
			},
		}),
	).toMatchObject({
		status: "refused",
		message: expect.stringContaining("only open and read"),
	});
	const automated = await use(automation);
	if (automated.status !== "queued") throw Error(JSON.stringify(automated));
	const claim = (reporterAccount: string) =>
		withCoreStore(env, () =>
			runMachineClaimRound(
				coreDb(env),
				{
					orgId: "org-1",
					machineName: "Studio",
					reporterId: "reporter-1",
					reporterAccount,
					limit: 10,
				},
				{ bindings: env },
			),
		);
	expect(await claim("user:kai")).not.toEqual(
		expect.arrayContaining([
			expect.objectContaining({ callId: opened.callId }),
		]),
	);
	expect(await claim("user:kai")).not.toEqual(
		expect.arrayContaining([
			expect.objectContaining({ callId: automated.callId }),
		]),
	);
	expect(await claim("user:robin")).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				callId: opened.callId,
				commandSession: isolated?.chat,
				browserOrganizationId: "org-1",
				browserMessageAt: open.browserMessageAt,
				browserAccess: { personId: "robin", tediName: "Research Tedi" },
				input: open.call.input,
			}),
			expect.objectContaining({
				callId: automated.callId,
				commandSession: isolated?.chat,
				browserOrganizationId: "org-1",
				browserAccess: { personId: "robin", tediName: "Research Tedi" },
				input: open.call.input,
			}),
		]),
	);
	expect(
		await use({ ...scope, op: "read", callId: opened.callId }),
	).toMatchObject({
		status: "call",
	});
	await sql("UPDATE os_workspaces SET machine_access = true WHERE id = $1", [
		workspaceId,
	]);
	expect(await read({}, named)).toMatchObject({ chat: commandSession });
	const readBrowserResult = {
		...scope,
		browserConversation: undefined,
		tediId: named.tediId,
		op: "read",
		callId: queued.callId,
	};
	expect(
		await use({ ...readBrowserResult, conversationId: "chat-1" }),
	).toMatchObject({ status: "call" });
	expect(
		await use({ ...readBrowserResult, conversationId: "chat-2" }),
	).toMatchObject({ status: "refused" });
	for (const agent of [
		{ externalAgentPrincipalId: "agent-1" },
		{ tediId: "tedi-research" },
		{ browserAgentSeat: { userId: "member-robin" } },
	])
		await expect(
			read(agent as Partial<BaseContext>, mine),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
});
