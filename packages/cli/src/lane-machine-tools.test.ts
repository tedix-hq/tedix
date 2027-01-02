import { afterEach, expect, mock, spyOn, test, vi } from "bun:test";
import {
	appendFileSync,
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { sharedBrowserHandler } from "./shared-browser";
import { desktopBrowser } from "./machine-browser";
import { ClaimMachineToolCallsResultSchema } from "@tedix/api-contract/schemas/machine-tool-calls";
import {
	BROWSER_REQUEST_UNKNOWN,
	browserSocketNames,
} from "@tedix/api-contract/schemas/machine-tool-inputs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	MACHINE_CALLS_PENDING_MESSAGE,
	MACHINE_CLAIM_CALLS_MESSAGE,
} from "@tedix/api-contract/schemas/machine-constants";
import {
	MACHINE_CHECKOUT_ISOLATION,
	MACHINE_CHECKOUT_ISOLATION_KEY,
} from "@tedix/api-contract/schemas/machine-grants";
import { parseMachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
import { CliReadError } from "./hooks/cli-json-read";
import { probeTediLane } from "./lane-executor-probe";
import { createMachineWritePolicy } from "./lane-machine-tools";
import { adoptMachineWorkspace } from "./lane-machine-workspace-lifecycle";
import { machineWorkspaces } from "./lane-machine-workspaces";
import {
	forgetLinkedMachineDevice,
	linkedMachineDevice,
} from "./machine-device";
import { readDesktopNightlyDiff } from "./machine-tool-desktop-nightly";
import { machineToolCommands } from "./machine-tool-commands";
import { machineDeploymentTools } from "./machine-tool-deployments";
import { machineToolHandlers } from "./machine-tool-handlers";
import { readRunnerState } from "./machine-runner-state";
import {
	appendMachineToolAudit,
	MACHINE_TOOLS_PAUSED_MESSAGE,
	machineToolAuditPath,
	type MachineToolAuditRecord,
} from "./machine-tools-audit";
import {
	machineServingPath,
	machineToolsIdentity,
	machineWritePolicyReason,
	machineWriteUnavailable,
	reportedMachineToolsIdentity,
} from "./machine-tools-identity";
import {
	answerMachineToolCall,
	createMachineToolsLoop,
	MACHINE_ANSWER_CONFIRM_MS,
	MACHINE_CLAIM_ARRIVAL_MS,
	type MachineSocket,
	type MachineToolClaimInput,
} from "./machine-tools-loop";
import { answerChatTurnWithClaude } from "./machine-chat-turn";
import { formatShipPlan, owedCommits, parseCommitFiles } from "./ship-plan";
import { RUNNERS_FILE } from "./supervise-runner-records";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

function tempRoot(name: string) {
	const root = mkdtempSync(join(tmpdir(), `tedix-${name}-`));
	roots.push(root);
	return root;
}

function git(cwd: string, args: string[], stdin?: string) {
	const result = Bun.spawnSync(["git", "-C", cwd, ...args], {
		stdin: stdin === undefined ? undefined : Buffer.from(stdin),
	});
	if (!result.success) throw new Error(result.stderr.toString());
	return result.stdout.toString().trim();
}

function initRepo(checkout: string) {
	git(checkout, ["init", "--quiet"]);
	appendFileSync(
		join(checkout, ".git", "config"),
		"[user]\nname = Machine test\nemail = test@example.com\n[commit]\ngpgsign = false\n[core]\nhooksPath = /dev/null\n",
	);
}

const scope = { organization: "org_acme", workspace: "connect" };

function runnerConfig(
	root: string,
	settings: {
		machineName?: string;
		machineWriteMode?: "allow";
	},
) {
	writeFileSync(
		join(root, RUNNERS_FILE),
		JSON.stringify({
			version: 1,
			runners: [{ ...scope, repo: root, executor: "codex", ...settings }],
		}),
	);
	return { TEDIX_CONFIG_DIR: root };
}

test("unknown checkout isolation is rejected by current and legacy runner input handling", async () => {
	const handler = mock(async () => "ran");
	const input = {
		command: "pwd",
		folder: "project",
		[MACHINE_CHECKOUT_ISOLATION_KEY]: "future",
	};
	expect(parseMachineToolInput("run_command", input).ok).toBe(false);
	expect(
		await answerMachineToolCall(
			{ run_command: handler },
			"run_command",
			input,
			{ callId: "isolated" },
		),
	).toEqual({
		ok: false,
		error: "Runner does not support the requested checkout isolation",
	});
	expect(handler).not.toHaveBeenCalled();
});

test.skipIf(process.platform !== "darwin")(
	"isolated commands prove the checkout and restrict descendants' file and network access",
	async () => {
		const root = realpathSync(tempRoot("isolated"));
		const checkout = join(root, "repo");
		const sibling = join(root, "repo-other");
		mkdirSync(checkout);
		mkdirSync(sibling);
		initRepo(checkout);
		writeFileSync(join(sibling, "sentinel"), "outside");
		symlinkSync(sibling, join(checkout, "outside"));
		const handlers = machineWorkspaces({
			checkout,
			configDir: root,
			mainCommit: async () => "",
			home: root,
			approvedFolders: { project: checkout, parent: sibling },
			env: { TEDIX_TEST_SECRET: "must-not-be-inherited" },
		}).handlers;
		const run = (command: string, folder = "project") =>
			answerMachineToolCall(
				handlers,
				"run_command",
				{
					command,
					folder,
					[MACHINE_CHECKOUT_ISOLATION_KEY]: MACHINE_CHECKOUT_ISOLATION,
				},
				{ callId: "isolated" },
			);
		const server = createServer((socket) => socket.end());
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", resolve);
		});
		try {
			const address = server.address();
			if (!address || typeof address === "string")
				throw new Error("Missing test listener");
			const dial = `/usr/bin/nc -z -w 2 127.0.0.1 ${address.port}`;
			expect(Bun.spawnSync(dial.split(" ")).exitCode).toBe(0);
			const result = await run(
				[
					"git diff --check || exit 3",
					'test -z "$TEDIX_TEST_SECRET" || exit 4',
					"printf inside > proof && /bin/cat proof || exit 5",
					"if /bin/cat ../repo-other/sentinel; then exit 6; fi",
					"if /bin/cat outside/sentinel; then exit 7; fi",
					"if (/bin/echo changed > ../repo-other/sentinel); then exit 8; fi",
					`if ${dial}; then exit 9; fi`,
				].join("\n"),
			);
			expect(result).toMatchObject({
				ok: true,
				result: expect.stringContaining(
					`Exit code 0\nIsolated checkout: ${checkout}\ninside`,
				),
			});
			expect(readFileSync(join(checkout, "proof"), "utf8")).toBe("inside");
			expect(readFileSync(join(sibling, "sentinel"), "utf8")).toBe("outside");
			expect(await run("pwd", "parent")).toMatchObject({
				ok: false,
				error: expect.stringContaining("approved Git checkout root"),
			});
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	},
);

test("failed policy reads keep writes allowed, retry quickly, and do not extend policy lifetime", async () => {
	vi.useFakeTimers();
	let now = Date.now();
	const clock = spyOn(Date, "now").mockImplementation(() => now);
	const refusal = new CliReadError(
		"private server diagnostic",
		"FORBIDDEN",
		403,
	);
	const read = mock(async (): Promise<"allow" | "off" | undefined> => undefined)
		.mockResolvedValueOnce("allow")
		.mockRejectedValueOnce(refusal)
		.mockRejectedValueOnce(refusal);
	const log = mock();
	const policy = createMachineWritePolicy(read, () => {}, log);
	const writeUnavailable = () =>
		machineWritePolicyReason(policy.current().writePolicy);
	const advance = async (ms: number) => {
		now += ms;
		vi.advanceTimersByTime(ms);
		await new Promise<void>((done) => queueMicrotask(done));
	};
	try {
		const unavailable = "The organization runner policy could not be read";
		expect(writeUnavailable()).toBe(unavailable);
		await policy.start();

		await advance(60_000);
		expect(writeUnavailable()).toBeUndefined();

		await advance(5_000);
		expect(read).toHaveBeenCalledTimes(3);
		expect(log.mock.calls).toEqual([
			["machine-write-policy-read-failed", "authorization"],
		]);

		now += 5 * 60_000 - 65_000 - 1;
		expect(writeUnavailable()).toBeUndefined();
		now += 1;
		expect(writeUnavailable()).toBe(unavailable);

		read.mockResolvedValueOnce("off");
		await advance(5_000);
		expect(writeUnavailable()).toBe(
			"Machine write tools are disabled by the organization runner policy",
		);
		expect(log).toHaveBeenLastCalledWith(
			"machine-write-policy-recovered",
			"off",
		);
	} finally {
		policy.stop();
		clock.mockRestore();
		vi.useRealTimers();
	}
});

test.each(["org_acme", "00000000-0000-4000-8000-0000000000a1"])(
	"a linked Mac stored as %s is found by id or verified alias until forgotten",
	(organizationId) => {
		const root = tempRoot("machine-device");
		const env = runnerConfig(root, { machineName: "Studio" });
		const canonicalId = "00000000-0000-4000-8000-0000000000a1";
		const device = {
			organizationId,
			deviceId: "00000000-0000-4000-8000-0000000000d2",
			key: `tdxdev_${"a".repeat(43)}`,
			name: "Studio (2)",
			linkedAt: "2026-12-14T08:00:00.000Z",
		};
		const other = {
			...device,
			organizationId: "org_other",
			deviceId: "00000000-0000-4000-8000-0000000000d3",
		};
		writeFileSync(
			join(root, "machine-devices.json"),
			JSON.stringify({ devices: [other, device] }),
		);
		writeFileSync(
			join(root, "machine-device-status.json"),
			JSON.stringify([
				{
					deviceId: device.deviceId,
					organizationId: canonicalId,
					descopeTenantId: scope.organization,
					lastSeenAt: null,
				},
			]),
		);
		expect(machineToolsIdentity(env)).toMatchObject({
			machineName: "Studio (2)",
			deviceId: device.deviceId,
		});
		expect(linkedMachineDevice(env, canonicalId)).toEqual(device);
		expect(linkedMachineDevice(env, "org_other")).toEqual(other);
		forgetLinkedMachineDevice(env, device.deviceId);
		const identity = machineToolsIdentity(env);
		expect(identity.machineName).toBe("Studio");
		expect(identity.deviceId).toBeUndefined();
		expect(linkedMachineDevice(env, canonicalId)).toBeUndefined();
		expect(linkedMachineDevice(env, "org_other")).toEqual(other);
	},
);

test("the organization policy withholds machine writes even when the local runner allows them", async () => {
	const root = tempRoot("machine-policy");
	const env = runnerConfig(root, { machineWriteMode: "allow" });
	mkdirSync(join(root, "machine-tools"));
	const identity = machineToolsIdentity(env);
	const now = Date.now();
	const report = (
		writePolicy: "allow" | "off",
		writePolicyExpiresAt?: number,
	) =>
		writeFileSync(
			machineServingPath(env),
			JSON.stringify({
				identity: JSON.stringify(identity),
				pid: process.pid,
				at: now,
				writePolicy,
				writePolicyExpiresAt,
			}),
		);
	report("allow", now + 1);
	expect(reportedMachineToolsIdentity(env, now).machineTools).toContain(
		"run_command",
	);
	expect(probeTediLane("cto", env, scope, now)).toEqual({ available: true });
	// Only a policy known to be off hides the tools: during a restart, or while
	// the policy cannot be read, a call waits instead of being refused.
	expect(reportedMachineToolsIdentity(env, now + 1).machineTools).toContain(
		"run_command",
	);
	expect(probeTediLane("cto", env, scope, now + 1)).toEqual({
		available: false,
		reason: "The organization runner policy could not be read",
	});

	report("off");
	expect(reportedMachineToolsIdentity(env, now).machineTools).not.toContain(
		"run_command",
	);
	expect(reportedMachineToolsIdentity(env, now).machineTools).toContain(
		"read_file",
	);
	const runCommand = mock(async () => "ran");

	let claims = 0;
	let result: MachineToolClaimInput["results"];
	const runner = createMachineToolsLoop({
		reporterId: "test",
		machineName: identity.machineName,
		claim: async (input) => {
			result = input.results;
			return {
				calls:
					claims++ === 0
						? [
								{
									callId: "queued",
									tool: "run_command",
									input: { command: "true" },
								},
							]
						: [],
			};
		},
		handlers: { run_command: runCommand },
		writeUnavailable: () => machineWriteUnavailable(env, scope, now),
		log: () => {},
	});
	await runner.cycle();
	await runner.inFlight();
	await runner.cycle();
	expect(runCommand).not.toHaveBeenCalled();
	expect(result).toEqual([
		{
			callId: "queued",
			ok: false,
			error: expect.stringContaining(
				"disabled by the organization runner policy",
			),
		},
	]);
});

test.skipIf(process.platform === "win32")(
	"only the Desktop channel owning a tab receives the draft, even when another build has focus",
	async () => {
		const root = mkdtempSync("/tmp/td-");
		roots.push(root);
		const received: {
			channel: string;
			browserMessageAt?: number;
			browserAccess?: unknown;
		}[] = [];
		const servers: ReturnType<typeof createServer>[] = [];
		try {
			for (const [channel, name] of Object.entries(browserSocketNames)) {
				const path = join(root, name);
				const server = createServer((socket) => {
					socket.once("data", (data) => {
						const input = JSON.parse(data.toString());
						if (input.request)
							received.push({
								channel,
								browserMessageAt: input.browserMessageAt,
								browserAccess: input.browserAccess,
							});
						socket.end(
							JSON.stringify({
								result: input.request
									? "ok"
									: input.account
										? channel === "nightly"
											? "signed-in"
											: "background"
										: channel === "local"
											? "owner"
											: "focused",
							}),
						);
					});
				});
				servers.push(server);
				await new Promise<void>((resolve, reject) =>
					server.once("error", reject).listen(path, resolve),
				);
				chmodSync(path, 0o600);
			}
			await desktopBrowser("org", root)(
				{
					action: "type",
					tab: crypto.randomUUID(),
					target: crypto.randomUUID(),
					text: "draft",
				},
				{
					callId: "test",
					requestedBy: { type: "tedi", id: "iris" },
					commandSession: "a".repeat(64),
					browserMessageAt: 1_800_000_000_000,
				},
			);
			expect(received).toEqual([
				{
					channel: "local",
					browserMessageAt: 1_800_000_000_000,
					browserAccess: undefined,
				},
			]);
		} finally {
			for (const server of servers) server.close();
		}
	},
);

test.skipIf(process.platform === "win32")(
	"a selector-based runner opens visible and background chats only in matching Nightly",
	async () => {
		const root = mkdtempSync("/tmp/td-");
		roots.push(root);
		const organization = "canonical-org-id";
		const personId = "sender";
		const visible = "a".repeat(64);
		const background = "b".repeat(64);
		const actions: { channel: string; input: unknown }[] = [];
		const servers: ReturnType<typeof createServer>[] = [];
		try {
			for (const [channel, name] of Object.entries(browserSocketNames)) {
				const path = join(root, name);
				const server = createServer((socket) => {
					socket.once("data", (data) => {
						const input = JSON.parse(data.toString());
						if (input.request) actions.push({ channel, input });
						const reply = (result: string) =>
							socket.end(JSON.stringify({ result }));
						if (channel === "stable")
							return socket.end(
								JSON.stringify({ error: BROWSER_REQUEST_UNKNOWN }),
							);
						if (input.request) return reply("opened");
						if (!input.account)
							return reply(input.route === visible ? "focused" : "none");
						const matches =
							input.account[0] === organization &&
							input.account[1] === personId;
						if (!matches) return reply("wrong-account");
						reply(channel === "nightly" ? "signed-in" : "owner");
					});
				});
				servers.push(server);
				await new Promise<void>((resolve, reject) =>
					server.once("error", reject).listen(path, resolve),
				);
				chmodSync(path, 0o600);
			}
			const requestedBy = { type: "tedi", id: "iris" };
			const browserMessageAt = 1_800_000_000_000;
			const request = { action: "open", url: "https://example.org" };
			const claimed = [
				{ commandSession: visible, organization, personId },
				{ commandSession: background, organization, personId },
				{ commandSession: visible, organization: "other-org", personId },
				{ commandSession: background, organization, personId: "other-person" },
			].map(({ commandSession, organization, personId }) => ({
				callId: crypto.randomUUID(),
				tool: "browser_tab",
				input: request,
				requestedBy,
				commandSession,
				browserOrganizationId: organization,
				browserMessageAt,
				browserAccess: { personId, tediName: "Iris" },
			}));
			const { calls } = ClaimMachineToolCallsResultSchema.parse({
				calls: claimed,
			});
			const claims = mock(
				async (
					_input: MachineToolClaimInput,
				): Promise<{ calls: typeof calls }> => ({
					calls: [],
				}),
			);
			claims.mockResolvedValueOnce({ calls });
			const loop = createMachineToolsLoop({
				machineName: "Test Mac",
				reporterId: "test",
				claim: claims,
				handlers: { browser_tab: desktopBrowser("tenant-selector", root) },
				log: () => {},
			});
			await loop.cycle();
			await loop.inFlight();
			await loop.cycle();
			expect(claims.mock.calls[1]?.[0].results).toEqual(
				expect.arrayContaining(
					claimed.map(({ callId }, index) =>
						index < 2
							? { callId, ok: true, result: "opened" }
							: {
									callId,
									ok: false,
									error: expect.stringContaining(
										"same Tedix account and organization",
									),
								},
					),
				),
			);
			expect(actions).toHaveLength(2);
			expect(actions).toEqual(
				expect.arrayContaining(
					[visible, background].map((chat) => ({
						channel: "nightly",
						input: {
							organization,
							chat,
							requestedBy,
							request,
							browserMessageAt,
							browserAccess: { personId, tediName: "Iris" },
						},
					})),
				),
			);
		} finally {
			for (const server of servers) server.close();
		}
	},
);

test("a second organization can only use the current chat's shared tabs", async () => {
	const tab = crypto.randomUUID();
	const share = {
		chat: "a".repeat(64),
		tedi: "iris",
		channel: "local" as const,
		tabs: [tab],
	};
	const ctx = {
		callId: "one",
		requestedBy: { type: "tedi" as const, id: "iris" },
		commandSession: share.chat,
	};
	const run = mock(async () =>
		JSON.stringify({
			tabs: [
				{ tab, sharedByPerson: true },
				{ tab: "another", sharedByPerson: true },
			],
		}),
	);
	let active = true;
	const handle = sharedBrowserHandler(() => (active ? share : undefined), run);
	const read = { action: "snapshot", tab };
	expect(JSON.parse(await handle({ action: "list" }, ctx)).tabs).toEqual([
		{ tab, sharedByPerson: true },
	]);
	await handle(read, ctx);
	await expect(
		handle(read, { ...ctx, commandSession: "b".repeat(64) }),
	).rejects.toThrow();
	await expect(
		handle(read, { ...ctx, requestedBy: { type: "tedi", id: "other" } }),
	).rejects.toThrow();
	await expect(
		handle(read, { ...ctx, requestedBy: { type: "user", id: "iris" } }),
	).rejects.toThrow();
	await expect(
		handle({ ...read, tab: crypto.randomUUID() }, ctx),
	).rejects.toThrow();
	await expect(
		handle({ action: "open", url: "https://example.org" }, ctx),
	).rejects.toThrow();
	active = false;
	await expect(handle(read, ctx)).rejects.toThrow();
	expect(run).toHaveBeenCalledTimes(2);
});

test("forwards a large browser picture only when the server opted in", async () => {
	const request = { action: "take_picture", tab: crypto.randomUUID() };
	const picture = `data:image/jpeg;base64,/9j/${"AAAA".repeat(30_000)}`;
	const preview = "data:image/jpeg;base64,/9j/2Q==";
	const cases = [
		{ callId: "new", tool: "browser_tab", input: request, largePicture: true },
		{ callId: "old", tool: "browser_tab", input: request },
	];
	let sent: MachineToolClaimInput["results"];
	const runner = createMachineToolsLoop({
		reporterId: "test",
		machineName: "Studio",
		claim: async ({ results }) => {
			sent = results;
			return { calls: results ? [] : cases };
		},
		handlers: {
			browser_tab: async (_, context) =>
				context?.largePicture ? picture : preview,
		},
		log: () => {},
	});
	await runner.cycle();
	await runner.inFlight();
	await runner.cycle();
	expect(sent).toContainEqual({ callId: "new", ok: true, result: picture });
	expect(sent).toContainEqual({ callId: "old", ok: true, result: preview });
});

test("lines typed during a restart wait for the policy, then run once and in order", async () => {
	const answer = Promise.withResolvers<"allow">();
	const policy = createMachineWritePolicy(
		() => answer.promise,
		() => {},
	);
	const typed: string[] = [];
	const calls = ["one", "two"].map((text) => ({
		callId: text,
		tool: "terminal_write",
		input: { terminal: "11111111-2222-4333-8444-555555555555", text },
	}));
	let claims = 0;
	let results: MachineToolClaimInput["results"];
	const runner = createMachineToolsLoop({
		reporterId: "test",
		machineName: "Studio",
		claim: async (input) => {
			results = input.results;
			// Delivered again while they wait.
			return { calls: claims++ < 2 ? calls : [] };
		},
		handlers: {
			terminal_write: async (input) => {
				typed.push(String(input.text));
				return "typed: yes";
			},
		},
		writeHeld: policy.wait,
		writeUnavailable: () =>
			machineWritePolicyReason(policy.current().writePolicy),
		log: () => {},
	});
	const reading = policy.start();
	try {
		await runner.cycle();
		await runner.cycle();
		expect(typed).toEqual([]);
		expect(runner.idle()).toBe(false);
		answer.resolve("allow");
		await reading;
		await runner.inFlight();
		await runner.cycle();
		expect(typed).toEqual(["one", "two"]);
		expect(results?.map(({ callId, ok }) => [callId, ok])).toEqual([
			["one", true],
			["two", true],
		]);
	} finally {
		policy.stop();
	}
});

test("a line still waiting when the runner stops is not typed", async () => {
	const policy = createMachineWritePolicy(
		() => new Promise(() => {}),
		() => {},
	);
	const write = mock(async () => "typed: yes");
	const runner = createMachineToolsLoop({
		reporterId: "test",
		machineName: "Studio",
		claim: async () => ({
			calls: [
				{
					callId: "one",
					tool: "terminal_write",
					input: {
						terminal: "11111111-2222-4333-8444-555555555555",
						text: "ls",
					},
				},
			],
		}),
		handlers: { terminal_write: write },
		writeHeld: policy.wait,
		log: () => {},
	});
	void policy.start();
	await runner.cycle();
	policy.stop();
	await runner.stopCommands();
	await runner.inFlight();
	expect(write).not.toHaveBeenCalled();
});

test("a write redelivered while it is running calls the handler once", async () => {
	const write = Promise.withResolvers<string>();
	const call = {
		callId: "write-1",
		tool: "write_file",
		input: { workspace: "test", path: "notes.txt", content: "hello" },
	};
	let claims = 0;
	let writes = 0;
	let results: MachineToolClaimInput["results"];
	const runner = createMachineToolsLoop({
		reporterId: "test",
		machineName: "Studio",
		claim: async (input) => {
			results = input.results;
			return { calls: claims++ < 2 ? [call] : [] };
		},
		handlers: {
			write_file: () => {
				writes += 1;
				return write.promise;
			},
		},
		log: () => {},
	});

	await runner.cycle();
	await runner.cycle();
	write.resolve("written");
	await runner.inFlight();
	await runner.cycle();

	expect(writes).toBe(1);
	expect(results).toEqual([
		{ callId: call.callId, ok: true, result: "written" },
	]);
});

test("a leaving process answers the call it already asked for and asks for no more", async () => {
	const listeners = new Map<string, (event: { data?: unknown }) => void>();
	const sent: string[] = [];
	const socket: MachineSocket = {
		send: (text) => sent.push(text),
		close: () => {},
		addEventListener: (type, listener) => listeners.set(type, listener),
	};
	const receive = (data: unknown) =>
		listeners.get("message")!({
			data: typeof data === "string" ? data : JSON.stringify(data),
		});
	const read = mock(async () => "text");
	const runner = createMachineToolsLoop({
		reporterId: "test",
		machineName: "Studio",
		claim: async () => ({
			calls: [],
			connection: { url: "wss://example.test", ticket: "ticket" },
		}),
		handlers: { read_file: read },
		log: () => {},
		openSocket: () => socket,
	});
	vi.useFakeTimers();
	try {
		await runner.cycle();
		// The server hands out waiting calls as the connection opens.
		expect(await runner.leave()).toBe(false);
		listeners.get("open")!({});
		expect(sent).toEqual([MACHINE_CLAIM_CALLS_MESSAGE]);

		const busy = runner.leave();
		receive({ callId: "one", tool: "read_file", input: { path: "a.txt" } });
		receive(MACHINE_CALLS_PENDING_MESSAGE);
		expect(sent).toHaveLength(1);
		await runner.inFlight();
		vi.advanceTimersByTime(MACHINE_CLAIM_ARRIVAL_MS);
		// Its answer is not confirmed yet, so it stays and asks again.
		expect(await busy).toBe(false);
		expect(read).toHaveBeenCalledTimes(1);
		expect(sent.at(-1)).toBe(MACHINE_CLAIM_CALLS_MESSAGE);

		receive({ answered: "one" });
		const free = runner.leave();
		vi.advanceTimersByTime(MACHINE_CLAIM_ARRIVAL_MS);
		expect(await free).toBe(true);
		const asked = sent.length;
		receive(MACHINE_CALLS_PENDING_MESSAGE);
		expect(sent).toHaveLength(asked);
	} finally {
		vi.useRealTimers();
		runner.close();
	}
});

test("an answer the server never confirms goes with a claim, so the process can leave", async () => {
	const listeners = new Map<string, (event: { data?: unknown }) => void>();
	const socket: MachineSocket = {
		send: () => {},
		close: () => {},
		addEventListener: (type, listener) => listeners.set(type, listener),
	};
	const claimed: MachineToolClaimInput["results"][] = [];
	const running: (number | undefined)[] = [];
	const runner = createMachineToolsLoop({
		reporterId: "test",
		machineName: "Studio",
		claim: async (input) => {
			claimed.push(input.results);
			return {
				calls: [],
				connection: { url: "wss://example.test", ticket: "ticket" },
			};
		},
		handlers: { read_file: async () => "text" },
		log: () => {},
		openSocket: () => socket,
		onRunningChange: (startedAt) => running.push(startedAt),
	});
	vi.useFakeTimers();
	try {
		await runner.cycle();
		listeners.get("open")!({});
		listeners.get("message")!({
			data: JSON.stringify({
				callId: "one",
				tool: "read_file",
				input: { path: "a.txt" },
			}),
		});
		await runner.inFlight();
		expect(running).toEqual([expect.any(Number), undefined]);
		await runner.cycle();
		expect(claimed.at(-1)).toBeUndefined();
		vi.advanceTimersByTime(MACHINE_ANSWER_CONFIRM_MS);
		await runner.cycle();
		expect(claimed.at(-1)).toEqual([
			{ callId: "one", ok: true, result: "text" },
		]);
		const left = runner.leave();
		vi.advanceTimersByTime(MACHINE_CLAIM_ARRIVAL_MS);
		expect(await left).toBe(true);
	} finally {
		vi.useRealTimers();
		runner.close();
	}
});

test("shared browser calls and tab changes use the socket without another HTTP claim", async () => {
	const listeners = new Map<string, (event: { data?: unknown }) => void>();
	const sent: string[] = [];
	const socket: MachineSocket = {
		send: (text) => sent.push(text),
		close: () => {},
		addEventListener: (type, listener) => listeners.set(type, listener),
	};
	const claim = mock(async () => ({
		calls: [],
		connection: { url: "wss://example.test", ticket: "ticket" },
	}));
	let tab = crypto.randomUUID();
	const runner = createMachineToolsLoop({
		reporterId: "test",
		machineName: "Studio",
		claim,
		handlers: { browser_tab: async () => "snapshot" },
		log: () => {},
		openSocket: () => socket,
		sharedBrowserTabs: () => [tab],
	});
	try {
		await runner.cycle();
		listeners.get("open")!({});
		expect(sent).toEqual([JSON.stringify({ tabs: [tab] })]);
		tab = crypto.randomUUID();
		runner.updateSharedBrowserTabs();
		expect(sent.at(-1)).toBe(JSON.stringify({ tabs: [tab] }));
		listeners.get("message")!({
			data: JSON.stringify({
				callId: "one",
				tool: "browser_tab",
				input: { action: "snapshot", tab },
			}),
		});
		await runner.inFlight();
		expect(sent.at(-1)).toBe(
			JSON.stringify({ callId: "one", ok: true, result: "snapshot" }),
		);
		listeners.get("message")!({ data: JSON.stringify({ answered: "one" }) });
		await runner.cycle();
		expect(claim).toHaveBeenCalledTimes(1);
	} finally {
		runner.close();
	}
});

test("the machine lists path changes after the base by ancestry, even when commit dates disagree", async () => {
	const root = tempRoot("machine-commits");
	initRepo(root);
	const history = [
		["desktop.txt", "Before release", 2026],
		["release.txt", "Release", 2025],
		["api.txt", "API change", 2025],
		["desktop.txt", "Desktop change", 2024],
	] as const;
	const mainRef = "refs/remotes/origin/main";
	const stream = history.map(([file, subject, year]) => {
		const timestamp = Date.UTC(year, 0, 1) / 1_000;
		return `commit ${mainRef}
committer Machine test <test@example.com> ${timestamp} +0000
data ${subject.length}
${subject}
M 100644 inline ${file}
data ${subject.length}
${subject}

`;
	});
	git(root, ["fast-import", "--quiet"], stream.join(""));
	const [desktop, unrelated, release] = git(root, [
		"rev-parse",
		mainRef,
		`${mainRef}~1`,
		`${mainRef}~2`,
	]).split("\n") as [string, string, string];
	const handlers = machineToolHandlers({ checkout: root, configDir: root });
	const list = (overrides = {}) =>
		answerMachineToolCall(handlers, "list_commits", {
			path: "desktop.txt",
			baseSha: release.slice(0, 10),
			...overrides,
		});
	expect(await list()).toEqual({
		ok: true,
		result: expect.stringMatching(
			new RegExp(`^${desktop.slice(0, 7)}[a-f0-9]* .* Desktop change$`),
		),
	});
	expect(await list({ headSha: unrelated })).toEqual({
		ok: true,
		result: "No commits",
	});
	expect(await list({ baseSha: "0000000000" })).toMatchObject({ ok: false });
});

test("closing a machine workspace preserves its commits or leaves an adopted checkout in place", async () => {
	const root = tempRoot("machine-workspace");
	const checkout = join(root, "source");
	mkdirSync(checkout);
	initRepo(checkout);
	git(checkout, ["commit", "--allow-empty", "-m", "Base"]);
	const main = git(checkout, ["rev-parse", "HEAD"]);
	const { folder, handlers } = machineWorkspaces({
		checkout,
		configDir: root,
		home: root,
		mainCommit: async () => main,
	});

	const opened = await handlers.open_workspace({ name: "test" });
	const id = opened.split("\n")[0]!.slice("workspace: ".length);
	const repo = await folder(id);
	git(repo, ["commit", "--allow-empty", "-m", "Workspace work"]);
	const commit = git(repo, ["rev-parse", "HEAD"]);
	const rescueRef = `refs/tedix/machine-workspaces/${id}`;
	await handlers.close_workspace({ workspace: id });
	expect(git(checkout, ["rev-parse", rescueRef])).toBe(commit);
	expect(existsSync(repo)).toBe(false);

	const adopted = await adoptMachineWorkspace(root, checkout);
	const registration = await folder(adopted);
	await handlers.close_workspace({ workspace: adopted });
	expect(existsSync(registration)).toBe(false);
	expect(git(checkout, ["rev-parse", "HEAD"])).toBe(main);
});

test("a tedi reads the owner's folders but never credential locations or anything outside the home folder", async () => {
	const root = tempRoot("machine-home");
	const home = join(root, "home");
	const outside = join(root, "outside");
	for (const folder of [
		"Downloads",
		".ssh",
		".tedix",
		"Library/Keychains",
		"Projects/app",
	])
		mkdirSync(join(home, folder), { recursive: true });
	mkdirSync(outside);
	writeFileSync(join(home, "Downloads", "notes.txt"), "first\nsecond\n");
	writeFileSync(join(home, ".ssh", "id_ed25519"), "private key\n");
	writeFileSync(join(home, ".tedix", "auth.json"), "{}\n");
	writeFileSync(join(home, "Projects", "app", ".env"), "TOKEN=1\n");
	writeFileSync(join(home, "Projects", "app", "server.pem"), "key\n");
	writeFileSync(join(outside, "secret.txt"), "outside\n");
	symlinkSync(join(home, ".ssh"), join(home, "Downloads", "keys"));
	symlinkSync(outside, join(home, "Downloads", "elsewhere"));
	const options = { checkout: root, configDir: join(home, ".tedix"), home };
	const on = machineToolHandlers({ ...options, write: true });
	const call = (tool: string, input: Record<string, unknown>) =>
		answerMachineToolCall(on, tool, input);

	const listed = await call("list_folder", { path: "~/Downloads" });
	expect(listed.ok && listed.result).toContain("notes.txt");
	const read = await call("read_file", { path: "~/Downloads/notes.txt" });
	expect(read.ok && read.result).toContain("1\tfirst");
	if (process.platform === "darwin") {
		copyFileSync(
			new URL(
				"../../../docs/public/assets/tedix-os-supplier-review.png",
				import.meta.url,
			),
			join(home, "Downloads", "screenshot.png"),
		);
		copyFileSync(
			join(home, "Downloads", "screenshot.png"),
			join(outside, "screenshot.png"),
		);
		const preview = await call("read_image", {
			path: "~/Downloads/screenshot.png",
		});
		expect(preview).toMatchObject({
			ok: true,
			result: expect.stringMatching(/^data:image\/jpeg;base64,\/9j\//),
		});
		expect(
			await call("read_image", {
				path: "~/Downloads/elsewhere/screenshot.png",
			}),
		).toMatchObject({
			ok: false,
			error: expect.stringContaining("leaves the home folder"),
		});
	}

	for (const [tool, path] of [
		["list_folder", "~/.ssh"],
		["read_file", "~/.ssh/id_ed25519"],
		["read_file", "~/.tedix/auth.json"],
		["list_folder", "~/Library/Keychains"],
		["read_file", "~/Projects/app/.env"],
		["read_file", "~/Projects/app/server.pem"],
		["read_file", "~/Downloads/keys/id_ed25519"],
		["read_file", "~/Downloads/elsewhere/secret.txt"],
		["read_file", "~/../outside/secret.txt"],
		["list_folder", "/etc"],
		["list_folder", "~/Projects/app/.git"],
		["list_folder", "~/Downloads/../.ssh"],
	] as const) {
		const refused = await call(tool, { path });
		expect([path, refused.ok]).toEqual([path, false]);
		expect(JSON.stringify(refused)).not.toMatch(/private key|outside\\n|TOKEN/);
	}

	// A machine whose owner did not switch the tools on reads only its repository.
	const off = machineToolHandlers(options);
	expect(
		(await answerMachineToolCall(off, "list_folder", { path: "~/Downloads" }))
			.ok,
	).toBe(false);
	expect(
		(
			await answerMachineToolCall(off, "read_file", {
				path: "~/Downloads/notes.txt",
			})
		).ok,
	).toBe(false);
});

test("a paused machine runs no call and records who asked", async () => {
	let paused = true;
	let ran = 0;
	const sent: MachineToolClaimInput["results"][] = [];
	const audits: MachineToolAuditRecord[] = [];
	const call = (callId: string) => ({
		callId,
		tool: "run_command",
		input: { command: "true" },
		requestedBy: { type: "tedi", id: "tedi-1" },
	});
	let next = [call("while-paused")];
	const runner = createMachineToolsLoop({
		reporterId: "test",
		machineName: "Studio",
		claim: async (input) => {
			sent.push(input.results);
			const calls = next;
			next = [];
			return { calls };
		},
		handlers: {
			run_command: async () => {
				ran += 1;
				return "ran";
			},
		},
		paused: () => paused,
		log: () => {},
		audit: (record) => audits.push(record),
	});
	await runner.cycle();
	await runner.inFlight();
	paused = false;
	next = [call("after-resume")];
	await runner.cycle();
	await runner.inFlight();
	await runner.cycle();
	expect(ran).toBe(1);
	expect(sent[1]).toEqual([
		{ callId: "while-paused", ok: false, error: MACHINE_TOOLS_PAUSED_MESSAGE },
	]);
	expect(audits.map((record) => [record.callId, record.ok])).toEqual([
		["while-paused", false],
		["after-resume", true],
	]);
	expect(audits[0]?.requestedBy).toEqual({ type: "tedi", id: "tedi-1" });
});

test.each(["log", "audit"] as const)(
	"a throwing %s callback does not keep the machine tool loop busy",
	async (failingCallback) => {
		const command = Promise.withResolvers<string>();
		const sent: MachineToolClaimInput["results"][] = [];
		const runner = createMachineToolsLoop({
			reporterId: "test",
			machineName: "Studio",
			claim: async (input) => {
				sent.push(input.results);
				return {
					calls:
						sent.length === 1
							? [
									{
										callId: "call",
										tool: "run_command",
										input: { command: "true" },
									},
								]
							: [],
				};
			},
			handlers: { run_command: () => command.promise },
			log: () => {
				if (failingCallback === "log") throw new Error("log unavailable");
			},
			audit: () => {
				if (failingCallback === "audit") throw new Error("audit unavailable");
			},
		});
		await runner.cycle();
		expect(runner.idle()).toBe(false);
		const stopping = runner.stopCommands();
		command.resolve("ran");
		await stopping;
		await runner.cycle();
		expect(sent[1]).toEqual([{ callId: "call", ok: true, result: "ran" }]);
		expect(runner.idle()).toBe(true);
	},
);

test("5 MB machine tool errors produce one usable audit line each under 3 KB", () => {
	const root = tempRoot("machine-audit");
	const path = machineToolAuditPath(root);
	const record = {
		callId: "failed-call",
		tool: "run_command",
		inputSha256: "a".repeat(64),
		write: true,
		ok: false,
		startedAt: "2026-12-14T08:00:00.000Z",
		durationMs: 5,
	} satisfies MachineToolAuditRecord;

	for (const character of ["x", "🛠", "\u0000"]) {
		const error = character.repeat(5_000_000 / Buffer.byteLength(character));
		appendMachineToolAudit(path, { ...record, error });
	}
	const lines = readFileSync(path, "utf8").trimEnd().split("\n");
	expect(lines).toHaveLength(3);
	for (const [index, character] of ["x", "🛠", "\u0000"].entries()) {
		const line = lines[index]!;
		expect(Buffer.byteLength(`${line}\n`)).toBeLessThan(3_000);
		expect(JSON.parse(line)).toMatchObject({
			callId: record.callId,
			ok: false,
			error: expect.stringContaining(character),
		});
	}
});

test("machine storage reports by area and cleans eligible folders with write tools", async () => {
	const root = tempRoot("machine-storage");
	const stale = join(
		root,
		"dispatchers",
		"runner",
		"runs",
		"old.expired-1700000000000",
	);
	mkdirSync(stale, { recursive: true });
	writeFileSync(join(stale, "junk"), "x".repeat(4096));
	const options = {
		checkout: root,
		configDir: root,
		env: { TEDIX_CONFIG_DIR: root },
	};
	const readOnly = machineToolHandlers(options);
	expect(readOnly.clean_storage).toBeUndefined();
	const storage = JSON.parse(await readOnly.read_storage({}));
	expect(storage).toMatchObject({
		areas: [{ name: "dispatchers", files: 1 }],
		partial: false,
	});
	const writable = machineToolHandlers({ ...options, write: true });
	expect(
		(await answerMachineToolCall(writable, "clean_storage", { path: root })).ok,
	).toBe(false);
	expect(existsSync(stale)).toBe(true);
	const result = await answerMachineToolCall(writable, "clean_storage", {});
	expect(result.ok && JSON.parse(result.result)).toMatchObject({
		expiredRuns: 1,
		dryRun: false,
	});
	expect(existsSync(stale)).toBe(false);
});

test("Ship owed counts commits touching a surface's paths, as Ship's path rule does", () => {
	const sha = (n: number) => String(n).repeat(40);
	const log = [
		`\x01${sha(1)}\0\napps/api/src/a.ts\0apps/api/src/a.test.ts\0`,
		`\x01${sha(2)}\0\napps/api/src/b.test.ts\0docs/x.md\0`,
		`\x01${sha(3)}\0\nbun.lock\0`,
		`\x01${sha(4)}\0`,
		`\x01${sha(5)}\0\napps/os/src/c.ts\0`,
	].join("");
	const owed = owedCommits(parseCommitFiles(log), [
		"bun.lock",
		"apps/api/**",
		"!apps/api/**/*.test.ts",
	]);
	expect(owed).toEqual([sha(1), sha(3), sha(4)]);
});

test("runner state counts recent events across log rotation and reports failure reasons and folder states", async () => {
	const root = tempRoot("runner-events");
	const runner = join(root, "dispatchers", "a1");
	mkdirSync(join(runner, "runs", "11111111-1111-4111-8111-111111111111-1"), {
		recursive: true,
	});
	mkdirSync(join(runner, "runs", "22222222-2222-4222-8222-222222222222-1"), {
		recursive: true,
	});
	writeFileSync(
		join(runner, "runs", "11111111-1111-4111-8111-111111111111-1", "data"),
		"x".repeat(20_000),
	);
	writeFileSync(
		join(runner, "11111111-1111-4111-8111-111111111111-1.json"),
		JSON.stringify({ phase: "deferred", outcome: "deferred" }),
	);
	writeFileSync(
		join(runner, "22222222-2222-4222-8222-222222222222-1.json"),
		JSON.stringify({ phase: "settling", pid: 2 ** 22 }),
	);
	writeFileSync(
		join(runner, "health-source.json"),
		JSON.stringify({ executor: "opencode" }),
	);
	const line = (minutes: number, event: string, reason?: string) =>
		JSON.stringify({
			at: new Date(Date.now() - minutes * 60_000).toISOString(),
			event,
			itemId: "cd59992f-0000-4000-8000-000000000001",
			reason,
		});
	writeFileSync(
		join(runner, "dispatcher.log.1"),
		[
			line(40, "disk-low"),
			line(39, "run-failed", "outside the window"),
			line(28, "disk-low", "free 9 GB below 10 GB"),
			line(27, "disk-low"),
		].join("\n"),
	);
	writeFileSync(
		join(runner, "dispatcher.log"),
		[
			line(20, "disk-low", "free 3 GB below 10 GB"),
			line(5, "disk-low", "checkout held for 1a2b3c4d"),
			line(4, "heartbeat-failed"),
			line(3, "run-failed", "database is locked (SQLITE_BUSY)"),
		].join("\n"),
	);
	writeFileSync(
		join(root, "supervisor.log"),
		`${new Date(Date.now() - 60_000).toISOString()} runners: a1 checkout held for 1a2b3c4d\n`,
	);
	const handlers = machineToolHandlers({ checkout: root, configDir: root });
	const summary = await handlers.read_runner_state({});
	expect(summary).toContain("run-failed 1");
	expect(summary).toMatch(
		/failed cd59992f .*database is locked \(SQLITE_BUSY\)/,
	);
	expect(summary).not.toContain("outside the window");

	const state = await handlers.read_runner_state({ event: "disk-low" });
	expect(state).toContain("All runners, disk-low, last 30 minutes: 4");
	expect(state).toContain(
		"events by type in the window: disk-low 4, heartbeat-failed 1",
	);
	expect(state).toMatch(/x2, latest \d\d:\d\dZ: free N GB below N GB/);
	expect(state).toContain("checkout held for <id>");
	const found = await handlers.read_runner_state({ needle: "1a2b3c4d" });
	expect(found).toContain('dispatcher.log lines containing "1a2b3c4d": 1');
	expect(found).toContain("runners: a1 checkout held for 1a2b3c4d");
	const storage = JSON.parse(await handlers.read_storage({}));
	const folders = storage.runFolders as {
		byState: Array<{ state: string; folders: number; bytes: number }>;
	};
	expect(
		folders.byState.map(({ state, folders }) => [state, folders]).sort(),
	).toEqual([
		["deferred", 1],
		["settling-stale", 1],
	]);
	expect(
		folders.byState.find(({ state }) => state === "deferred")!.bytes,
	).toBeGreaterThanOrEqual(20_000);
});

test("runner state says the person paused the runners, and when", async () => {
	const root = tempRoot("runner-paused");
	const handlers = machineToolHandlers({ checkout: root, configDir: root });
	const idle = await handlers.read_runner_state({});
	expect(idle).toContain("Pause: not paused.");
	expect(idle).toContain("No runners here");
	writeFileSync(join(root, "runners-paused"), "2026-12-15T10:23:27.000Z");
	const state = await handlers.read_runner_state({});
	expect(state).toContain(
		"runners are paused by the person since 2026-12-15T10:23:27.000Z",
	);
	expect(state).not.toContain("offline");
});

test("runner state counts a fixed window's events apart from held stock, and an unreadable log as unavailable", async () => {
	const root = tempRoot("runner-window");
	const now = Date.parse("2026-12-19T22:30:00.000Z");
	const at = (minutes: number) =>
		new Date(now - minutes * 60_000).toISOString();
	const runner = (name: string, log?: string[]) => {
		const directory = join(root, "dispatchers", name);
		mkdirSync(directory, { recursive: true });
		writeFileSync(
			join(directory, "health-source.json"),
			JSON.stringify({ executor: name, cliVersion: "2.0.0" }),
		);
		if (log) writeFileSync(join(directory, "dispatcher.log"), log.join("\n"));
		return directory;
	};
	const event = (minutes: number, name: string) =>
		JSON.stringify({ at: at(minutes), event: name, itemId: "a", reason: "" });
	// Two runs held before the window: stock now, no held event in it.
	const a1 = runner("a1", [
		event(50, "request-held"),
		event(31, "routed"),
		event(29, "routed"),
		event(28, "admitted"),
		event(3, "settled"),
		event(-1, "routed"),
	]);
	for (const id of ["1", "2"])
		writeFileSync(
			join(a1, `0000000${id}-0000-4000-8000-000000000000-1.json`),
			JSON.stringify({ phase: "deferred", held: true, note: "waits" }),
		);
	const env = {};
	const state = await readRunnerState(
		{ configDir: root, env, now },
		{ minutes: 30 },
	);
	expect(state).toContain(
		"Observed 2026-12-19T22:30:00.000Z (UTC). Window: last 30 minutes, 2026-12-19T22:00:00.000Z to 2026-12-19T22:30:00.000Z.",
	);
	expect(state).toContain("Pause: not paused.");
	expect(state).toMatch(/Active CLI version \(answering this call\): \S+/);
	expect(state).toContain(
		"All runners, events in the window: routed 1, admitted 1, settled 1, run-failed 0, request-held 0",
	);
	expect(state).toContain(
		"All runners now: live runs 0, held (stock, from receipts) 2",
	);
	expect(state).toContain("Runner a1 (CLI 2.0.0, not running)");

	// A runner with no log leaves the totals unknown, never zero.
	runner("b2");
	const partial = await readRunnerState(
		{ configDir: root, env, now },
		{ minutes: 30 },
	);
	expect(partial).toContain(
		"All runners, events in the window: unavailable (no dispatcher.log for b2)",
	);
	expect(partial).toContain(
		"Events 22:00Z to 22:30Z: unavailable (no dispatcher.log to read)",
	);
	expect(partial).toContain("routed 1, admitted 1, settled 1");
});

test("runner state reports the push queue's depth, the running train and the last trains", async () => {
	const root = tempRoot("runner-queue");
	const common = join(root, "runner-repos", "source-local", ".git");
	mkdirSync(join(common, "push-queue"), { recursive: true });
	const now = Date.now();
	writeFileSync(
		join(common, "push-queue", `${now - 90_000}-${process.pid}-a`),
		"",
	);
	writeFileSync(
		join(common, "push-queue.lock"),
		JSON.stringify({
			pid: process.pid,
			startedAt: now - 40_000,
			train: true,
			lanes: ["a", "b"],
		}),
	);
	writeFileSync(
		join(common, "push-queue-history.jsonl"),
		[
			{ startedAt: now - 500_000, finishedAt: now - 400_000, lanes: 1 },
			{ startedAt: now - 390_000, finishedAt: now - 300_000, lanes: 2 },
			{ startedAt: now - 290_000, finishedAt: now - 270_000, lanes: 1 },
			{ startedAt: now - 260_000, finishedAt: now - 200_000, lanes: 3 },
		]
			.map((row) => JSON.stringify(row))
			.join("\n"),
	);
	const state = await machineToolHandlers({
		checkout: root,
		configDir: root,
	}).read_runner_state({});
	expect(state).toContain(
		"Push queue source-local: 1 waiting, the oldest for 9",
	);
	expect(state).toContain("a train of 2 lanes has run for 4");
	expect(state).toContain(
		"Last trains, oldest first: 90s (2 lanes), 20s (1 lanes), 60s (3 lanes).",
	);
});

test("runner state marks counts as lower bounds when a busy log exceeds its tail budget", async () => {
	const root = tempRoot("runner-large-log");
	const directory = join(root, "dispatchers", "busy");
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "health-source.json"), '{"executor":"busy"}');
	const now = Date.now();
	writeFileSync(
		join(directory, "dispatcher.log.1"),
		`${JSON.stringify({ at: new Date(now - 31 * 60_000).toISOString(), event: "routed" })}\n`,
	);
	writeFileSync(
		join(directory, "dispatcher.log"),
		`${JSON.stringify({ at: new Date(now - 1_000).toISOString(), event: "routed", reason: "x".repeat(1024 * 1024) })}\n${JSON.stringify({ at: new Date(now).toISOString(), event: "routed" })}\n`,
	);
	const state = await readRunnerState(
		{ configDir: root, env: {}, now },
		{ event: "routed" },
	);
	expect(state).toContain(
		"All runners, events in the window: at least routed 1",
	);
	expect(state).toContain("All runners, routed, last 30 minutes: at least 1");
});

test("Ship owed waits for a cold plan and refreshed main before scanning, then reuses metadata", async () => {
	const remote = tempRoot("ship-origin");
	initRepo(remote);
	git(remote, ["checkout", "-b", "main"]);
	git(remote, ["commit", "--allow-empty", "-m", "deployed"]);
	const deployed = git(remote, ["rev-parse", "HEAD"]);
	const checkout = tempRoot("ship-owed");
	git(remote, ["clone", "--quiet", remote, checkout]);
	git(checkout, ["update-ref", "refs/tedix/machine-tools/main", deployed]);
	mkdirSync(join(remote, "apps/api"), { recursive: true });
	writeFileSync(join(remote, "apps/api/index.ts"), "export {};\n");
	git(remote, ["add", "apps"]);
	git(remote, ["commit", "-m", "api change"]);
	const main = git(remote, ["rev-parse", "HEAD"]);
	expect(git(checkout, ["rev-parse", "origin/main"])).toBe(deployed);

	const metadata = tempRoot("ship-metadata");
	writeFileSync(
		join(metadata, "lag.json"),
		JSON.stringify({
			head: deployed,
			measuredAt: "2026-12-27T07:26:58.191Z",
			lags: [
				{
					surface: "api",
					deployedSha: deployed,
					commitsBehind: 0,
					unreadable: null,
					owed: [],
				},
			],
		}),
	);
	const archive = Bun.spawnSync(["zip", "-q", "plan.zip", "lag.json"], {
		cwd: metadata,
	});
	expect(archive.success).toBe(true);
	writeFileSync(
		join(metadata, "gh"),
		'#!/bin/sh\nexec cat "${0%/*}/plan.zip"\n',
		{ mode: 0o755 },
	);
	const { promise: planReady, resolve: releasePlan } =
		Promise.withResolvers<void>();
	const contents = {
		encoding: "base64",
		content: Buffer.from(
			JSON.stringify({ surfaces: { api: { paths: ["apps/api/**"] } } }),
		).toString("base64"),
	};
	const gh = mock(async ([, path]: string[]) => {
		let body: unknown;
		if (path?.includes("/contents/")) body = contents;
		else if (path?.includes("/workflows?")) {
			await planReady;
			body = { workflows: [{ id: 1, name: "Ship" }] };
		} else if (path?.includes("/workflows/1/runs?")) {
			body = {
				workflow_runs: [
					{
						id: 2,
						name: "Ship",
						status: "completed",
						conclusion: "success",
						head_branch: "main",
						head_sha: deployed,
					},
				],
			};
		} else if (path?.includes("/runs/2/artifacts?")) {
			body = { artifacts: [{ id: 3, name: "ship-plan", size_in_bytes: 512 }] };
		} else throw new Error(`Unexpected Ship request: ${path}`);
		return {
			status: 0,
			signal: null,
			stdout: JSON.stringify(body),
			stderr: "",
		};
	});
	const env = { TEDIX_LANE_SHIP_REPOSITORY: "example/ops" };
	const commands = machineToolCommands(checkout, {});
	const ghEnv = { ...commands.ghEnv, PATH: `${metadata}:/usr/bin:/bin` };
	const { read_ship_owed: shipOwed } = machineDeploymentTools(
		{
			...commands,
			repositoryName: async () => "example/product",
			gh,
			ghEnv,
		},
		{ checkout },
		env,
	);
	const pending = shipOwed();
	await Bun.sleep(3_600);
	releasePlan();
	const report = await pending;
	expect(report).toContain(`machine main ${main}`);
	expect(report).toContain(
		`api: owed=1 (deployed ${deployed.slice(0, 10)}, from the cached Ship plan)`,
	);
	// The path count owes one commit; Ship's own plan owes none.
	expect(report).toContain(
		`Ship's own plan (lag.json): head ${deployed}, measured 2026-12-27T07:26:58.191Z, run success, https://github.com/example/ops/actions/runs/2.`,
	);
	expect(report).toContain(
		`- api: plan owed=0 (deployed ${deployed.slice(0, 10)})`,
	);
	expect(await shipOwed()).toBe(report);
	expect(gh).toHaveBeenCalledTimes(4);
}, 10_000);

test("Ship owed can use an updated origin/main and health when refreshes fail", async () => {
	const checkout = tempRoot("ship-owed-fallback");
	initRepo(checkout);
	git(checkout, ["commit", "--allow-empty", "-m", "deployed"]);
	const deployed = git(checkout, ["rev-parse", "HEAD"]);
	git(checkout, ["update-ref", "refs/tedix/machine-tools/main", deployed]);
	writeFileSync(join(checkout, "api.ts"), "export {};\n");
	git(checkout, ["add", "api.ts"]);
	git(checkout, ["commit", "-m", "api change"]);
	const main = git(checkout, ["rev-parse", "HEAD"]);
	git(checkout, ["update-ref", "refs/remotes/origin/main", main]);
	const contents = {
		encoding: "base64",
		content: Buffer.from(
			JSON.stringify({
				surfaces: {
					api: { paths: ["api.ts"], health: "https://api.example.test/health" },
				},
			}),
		).toString("base64"),
	};
	const gh = mock(async ([, path]: string[]) =>
		path?.includes("/contents/")
			? {
					status: 0,
					signal: null,
					stdout: JSON.stringify(contents),
					stderr: "",
				}
			: {
					status: 1,
					signal: null,
					stdout: "",
					stderr: "Ship API unavailable",
				},
	);
	const { read_ship_owed: shipOwed } = machineDeploymentTools(
		{
			...machineToolCommands(checkout, {}),
			repositoryName: async () => "example/product",
			gh,
		},
		{
			checkout,
			fetch: Object.assign(
				async () => Response.json({ deployedSha: deployed }),
				{
					preconnect: fetch.preconnect,
				},
			),
		},
		{ TEDIX_LANE_SHIP_REPOSITORY: "example/ops" },
	);
	const report = await shipOwed();
	expect(report).toContain(`machine main ${main}`);
	expect(report).toContain(
		`api: owed=1 (deployed ${deployed.slice(0, 10)}, from /health)`,
	);
	expect(report).toContain("Ship's own plan (lag.json): unknown.");
	expect(report).not.toContain("plan owed=");
});

test("The Ship plan report keeps owed inputs, unknowns and every surface within one answer", () => {
	const sha = "a".repeat(40);
	const runUrl = "https://github.com/example/ops/actions/runs/2";
	const latest = { runUrl, status: "success", newer: [] };
	const report = formatShipPlan({
		...latest,
		newer: [
			{ runUrl: `${runUrl}2`, status: "in_progress", unreadable: false },
			{ runUrl: `${runUrl}1`, status: "failure", unreadable: true },
		],
		plan: {
			head: sha,
			lags: [
				{
					surface: "api",
					commitsBehind: 3,
					owed: [{ sha, subject: "Add\nroute", why: "apps/api/index.ts" }],
				},
				{
					surface: "mcp-ui",
					commitsBehind: null,
					unreadable: "split rollout",
				},
				{ surface: "os", deployedSha: sha },
				{ surface: "docs", commitsBehind: 1, contractsBehind: ["session"] },
			],
		},
	});
	expect(report.split("\n").slice(1)).toEqual([
		`Newer Ship run ${runUrl}2 (in_progress): plan unknown, no ship-plan artifact was found.`,
		`Newer Ship run ${runUrl}1 (failure): plan unknown, its ship-plan artifact is unreadable.`,
		"- api: plan owed=3",
		"    aaaaaaaaaa Add route; why: apps/api/index.ts",
		"    2 more owed, not listed here",
		"- mcp-ui: plan owed=unknown unreadable: split rollout",
		"- os: plan owed=unknown (deployed aaaaaaaaaa)",
		"- docs: plan owed=1 contracts behind: session",
	]);

	const large = formatShipPlan({
		...latest,
		plan: {
			head: sha,
			lags: Array.from({ length: 20 }, (_, index) => ({
				surface: `surface-${index}`,
				commitsBehind: 20,
				owed: Array.from({ length: 20 }, () => ({
					sha,
					subject: "s".repeat(500),
					why: "w".repeat(500),
				})),
			})),
		},
	});
	expect(large.length).toBeLessThan(13_000);
	expect(large.match(/plan owed=20/g)).toHaveLength(20);
	expect(large.match(/more owed, not listed here/g)).toHaveLength(20);
});

test("Desktop Nightly verifies published source against sampled main before reporting exact path changes", async () => {
	const publishedSha = "a".repeat(40);
	const mainSha = "b".repeat(40);
	const missingSha = "c".repeat(40);
	const divergentSha = "d".repeat(40);
	const changes =
		"A\tapps/desktop/added.ts\nR100\tapps/desktop/before.ts\tapps/desktop/after.ts\nD\tapps/desktop/removed.ts\n";
	let shallow = false;
	const version = "1.2.3-nightly.20261219.5";
	const latestUrl = "https://downloads.tedix.dev/desktop/nightly/latest.json";
	const manifestUrl = `https://downloads.tedix.dev/desktop/nightly/releases/${version}/manifest.json`;
	let pointerSha = publishedSha;
	let manifestSha = publishedSha;
	const fetchRelease = Object.assign(async (input: string | URL | Request) => {
		const url = new URL(String(input));
		const metadata = { schemaVersion: 1, version };
		if (`${url.origin}${url.pathname}` === latestUrl)
			return Response.json(
				{ ...metadata, sourceSha: pointerSha, manifestUrl },
				{ headers: { "cache-control": "no-store" } },
			);
		expect(url.href).toBe(manifestUrl);
		return Response.json({ ...metadata, sourceSha: manifestSha });
	}, fetch);
	const git = mock(async ([command, ...args]: string[]) => {
		const result = (stdout: string, status = 0) => ({
			stdout,
			status,
			signal: null,
			stderr: "",
		});
		switch (command) {
			case "ls-remote":
				return result(`${mainSha}\trefs/heads/main\n`);
			case "cat-file":
				return args[1] === missingSha ? result("", 128) : result("commit\n");
			case "merge-base":
				return result("", args[1] === divergentSha ? 1 : 0);
			case "rev-parse":
				return result(`${shallow}\n`);
			case "diff":
				return result(changes);
			default:
				throw new Error(`Unexpected Git command ${command}`);
		}
	});
	const report = async () =>
		JSON.parse(await readDesktopNightlyDiff(git, fetchRelease));

	const sample = await report();
	expect(sample).toMatchObject({
		status: "verified",
		publishedSha,
		mainSha,
		nameStatus: changes,
	});
	expect(git).toHaveBeenCalledWith([
		"merge-base",
		"--is-ancestor",
		publishedSha,
		mainSha,
	]);
	expect(git).toHaveBeenLastCalledWith([
		"diff",
		"--name-status",
		"-M",
		publishedSha,
		mainSha,
		"--",
		"apps/desktop/",
	]);

	for (const [sourceSha, reason] of [
		[missingSha, "missing"],
		[divergentSha, "not an ancestor"],
	] as const) {
		pointerSha = manifestSha = sourceSha;
		const unavailable = await report();
		expect(unavailable).toMatchObject({
			status: "unavailable",
			publishedSha: sourceSha,
			mainSha,
			reason: expect.stringContaining(reason),
		});
		expect(unavailable).not.toHaveProperty("nameStatus");
	}

	shallow = true;
	const incompleteHistory = await report();
	expect(incompleteHistory).toMatchObject({
		status: "unavailable",
		reason: expect.stringContaining("Git history"),
	});
	expect(incompleteHistory).not.toHaveProperty("nameStatus");

	pointerSha = publishedSha;
	const mismatch = await report();
	expect(mismatch).toMatchObject({
		status: "unavailable",
		reason: expect.stringContaining("disagree"),
	});
	expect(mismatch).not.toHaveProperty("nameStatus");
});

test.each(["stopped", "offline"])(
	"ends the program of a chat reply that is %s, with what it started",
	async (cause) => {
		const root = tempRoot("stop-reply");
		const command = join(root, "claude");
		const pidFile = join(root, "pid");
		writeFileSync(
			command,
			`#!/bin/sh\nsleep 30 & echo $! > "${pidFile}.new" && mv "${pidFile}.new" "${pidFile}"\nwait\n`,
			{ mode: 0o755 },
		);
		let claims = 0;
		let sent: MachineToolClaimInput["results"];
		const runner = createMachineToolsLoop({
			reporterId: "test",
			machineName: "Studio",
			chatCheck: { everyMs: 20, timeoutMs: 1_000 },
			claim: async ({ recheck, results }) => {
				if (recheck) {
					if (!existsSync(pidFile)) return { calls: [], endedCalls: [] };
					if (cause === "offline") throw new Error("fetch failed");
					return { calls: [], endedCalls: recheck };
				}
				sent = results;
				return {
					calls: claims++
						? []
						: [
								{
									callId: "reply",
									tool: "run_chat_turn",
									input: { system: "s", prompt: "p" },
								},
							],
				};
			},
			handlers: {
				run_chat_turn: (input, context) =>
					answerChatTurnWithClaude(
						{ system: String(input.system), prompt: String(input.prompt) },
						{
							command,
							env: { PATH: process.env.PATH },
							signal: context?.signal,
						},
					),
			},
			log: () => {},
		});
		await runner.cycle();
		await runner.inFlight();
		const pid = Number(readFileSync(pidFile, "utf8"));
		for (let tries = 0; tries < 100 && alive(pid); tries++) await Bun.sleep(10);
		expect(alive(pid)).toBe(false);
		await runner.cycle();
		expect(sent).toEqual(
			cause === "stopped"
				? undefined
				: [
						{
							callId: "reply",
							ok: false,
							error: expect.stringContaining("lost its connection"),
						},
					],
		);
	},
);

function alive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}
