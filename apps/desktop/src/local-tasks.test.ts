import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, mock, spyOn, test } from "bun:test";

const log = mock<(line: string) => void>();
mock.module("./log", () => ({ log }));

const { openCodeAnswer, runFolderTasks } = await import("./local-tasks");

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

test("starts a ready task past 50 waiting ones, and leaves another folder's task alone", async () => {
	const items = [
		...Array.from({ length: 60 }, (_, index) => ({
			id: `waiting-${index}`,
			projectId: "p",
			executorType: "external_agent",
			executorId: "claude-code",
			dispatchState: "waiting",
		})),
		{
			id: "other-folder-task",
			projectId: "q",
			executorType: "external_agent",
			executorId: "claude-code",
			dispatchState: "ready",
		},
		{
			id: "ready-task",
			projectId: "made-on-the-work-page",
			executorType: "external_agent",
			executorId: "claude-code",
			dispatchState: "ready",
		},
	];
	const controller = new AbortController();
	const started = Promise.withResolvers<unknown>();
	let listInput: Record<string, unknown> | undefined;
	globalThis.fetch = (async (url: string, init: RequestInit) => {
		const { json } = JSON.parse(String(init.body)) as {
			json: Record<string, unknown>;
		};
		if (String(url).endsWith("/workItems/list")) {
			listInput = json;
			const matching = items.filter(
				(item) => !json.dispatchReadyOnly || item.dispatchState === "ready",
			);
			return Response.json({
				json: { data: matching.slice(0, json.limit as number) },
			});
		}
		if (String(url).endsWith("/projects/list"))
			return Response.json({
				json: {
					data: [
						{ id: "p", key: "folder-1" },
						{ id: "q", key: "folder-2" },
						{ id: "made-on-the-work-page", key: "general" },
					],
				},
			});
		if (String(url).endsWith("/externalAgentIdentity/openOwnerHostSession"))
			return Response.json({ json: { session: { id: "session-1" } } });
		if (String(url).endsWith("/workItems/startAttempt"))
			started.resolve(json.id);
		controller.abort();
		return Response.json({ json: { message: "stop" } }, { status: 500 });
	}) as unknown as typeof fetch;

	runFolderTasks(
		"/tmp/folder",
		{ workspaceId: "w", projectId: "p", appId: "a" },
		() => [
			{ executor: "claude-code", label: "Claude Code", command: "claude" },
		],
		AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
	);
	expect(await started.promise).toBe("ready-task");
	expect(listInput).toMatchObject({
		executorType: "external_agent",
		executor: ["claude-code"],
	});
});

const task = {
	id: "task-1",
	projectId: "project-1",
	title: "Test folder task",
	description: null,
	disposition: "accepted",
	executorId: "local-api-openai",
	executorType: "external_agent",
	dispatchState: "ready",
};

test("waits quietly for an agent, then starts a task without reopening the folder", async () => {
	const controller = new AbortController();
	const firstScan = Promise.withResolvers<void>();
	const started = Promise.withResolvers<unknown>();
	let installed = false;
	log.mockReset();
	const respond = async (
		url: Parameters<typeof fetch>[0],
		init?: RequestInit,
	) => {
		const path = String(url).replace("http://localhost:8790/rpc/", "");
		const { json } = JSON.parse(String(init?.body));
		switch (path) {
			case "workItems/list":
				return json.executor?.length
					? Response.json({
							json: { data: [{ ...task, executorId: "claude-code" }] },
						})
					: Response.json(
							{ json: { message: "Input validation failed: executor" } },
							{ status: 400 },
						);
			case "externalAgentIdentity/openOwnerHostSession":
				return Response.json({ json: { session: { id: "session-1" } } });
			case "workItems/startAttempt":
				started.resolve(json.id);
				controller.abort();
				return Response.json({ json: { message: "stop" } }, { status: 500 });
			default:
				throw new Error(`Unexpected request: ${path}`);
		}
	};
	const fetchMock = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(respond, { preconnect: fetch.preconnect }),
	);

	try {
		runFolderTasks(
			import.meta.dir,
			{ projectId: "project-1", workspaceId: "workspace-1", appId: "app-1" },
			() => {
				if (installed)
					return [
						{
							executor: "claude-code",
							label: "Claude Code",
							command: "claude",
						},
					];
				firstScan.resolve();
				return [];
			},
			controller.signal,
		);
		await firstScan.promise;
		installed = true;
		expect(await started.promise).toBe(task.id);
		const lists = fetchMock.mock.calls.filter(([url]) =>
			String(url).endsWith("/workItems/list"),
		);
		expect(
			lists.map(([, init]) => JSON.parse(String(init?.body)).json.executor),
		).toEqual([["claude-code"]]);
		expect(log.mock.calls.flat().join("\n")).not.toContain(
			"could not read tasks",
		);
	} finally {
		controller.abort();
		fetchMock.mockRestore();
	}
}, 10_000);

test.each([
	["externalAgentIdentity/openOwnerHostSession", "did not start"],
	["workItems/startAttempt", "did not start"],
	["workItems/settleAttempt", "could not save"],
])(
	"reports a failure from %s at the right stage",
	async (failure, expected) => {
		const controller = new AbortController();
		const reported = Promise.withResolvers<string>();
		log.mockReset();
		log.mockImplementation((line) => {
			if (line.includes("Request refused")) reported.resolve(line);
		});
		const respond = async (url: Parameters<typeof fetch>[0]) => {
			const path = String(url).replace("http://localhost:8790/rpc/", "");
			if (path === failure)
				return Response.json(
					{ json: { message: "Request refused" } },
					{ status: 503 },
				);
			switch (path) {
				case "workItems/list":
					return Response.json({ json: { data: [task] } });
				case "externalAgentIdentity/openOwnerHostSession":
					return Response.json({ json: { session: { id: "session-1" } } });
				case "workItems/startAttempt":
					return Response.json({ json: { attempt: { id: "attempt-1" } } });
				case "https://api.openai.com/v1/chat/completions":
					return Response.json({
						choices: [{ message: { content: "Done." } }],
					});
				default:
					throw new Error(`Unexpected request: ${path}`);
			}
		};
		const fetchMock = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(respond, { preconnect: fetch.preconnect }),
		);

		try {
			runFolderTasks(
				import.meta.dir,
				{ projectId: "project-1", workspaceId: "workspace-1", appId: "app-1" },
				() => [
					{
						executor: "local-api-openai",
						label: "Test agent",
						provider: "openai",
						key: "test-key",
						model: "test-model",
					},
				],
				controller.signal,
			);

			const message = await reported.promise;
			expect(message).toContain(task.id);
			expect(message).toContain(expected);
			const messages = log.mock.calls.flat().join("\n");
			expect(messages.includes("started task")).toBe(
				failure === "workItems/settleAttempt",
			);
			expect(messages).not.toContain("finished");
		} finally {
			controller.abort();
			fetchMock.mockRestore();
		}
	},
);

test("goes on with the chat of a run the app left open, and Stop ends it", async () => {
	const chat = { workspaceId: "w", chatId: "chat-1", turnId: "turn-1" };
	const controller = new AbortController();
	const settled = Promise.withResolvers<unknown>();
	const chatCalls: unknown[] = [];
	const ended: unknown[] = [];
	const left = { id: task.id, attemptId: "attempt-1", sessionId: "session-0" };
	let open = [left];
	let stopped = false;
	const respond = async (
		url: Parameters<typeof fetch>[0],
		init?: RequestInit,
	) => {
		const path = String(url).replace("http://localhost:8790/rpc/", "");
		const { json } = JSON.parse(String(init?.body));
		const reply = (value: unknown) => Response.json({ json: value });
		switch (path) {
			case "workItems/list":
				return reply({ data: [{ ...task, executorId: "tedi" }] });
			case "externalAgentIdentity/openOwnerHostSession":
				return reply({ session: { id: "session-1" } });
			case "workItems/listAttempts":
				return reply({
					data: [{ outcome: "expired", metadata: { localChat: chat } }],
				});
			case "workItems/startAttempt":
				expect(json.metadata).toMatchObject({ localChat: chat });
				return reply({ attempt: { id: "attempt-2" } });
			case "osWorkspaces/workspaces/localTask":
				return reply({
					status: stopped ? "cancelled" : "running",
					reply: null,
					error: null,
					approvals: 0,
					changed: false,
					denied: false,
					steps: [],
					next: 0,
				});
			case "osWorkspaces/workspaces/runLocalTask":
				chatCalls.push([json.action, json.turnId]);
				stopped ||= json.action === "stop";
				return reply({ ok: true });
			case "workItems/appendAttemptSteps":
				return reply({
					pending: stopped ? [] : [{ id: "m1", kind: "stop", body: "" }],
				});
			case "workItems/settleAttempt":
				ended.push([json.attemptId, json.outcome]);
				if (json.attemptId === left.attemptId) return reply({});
				settled.resolve(json);
				controller.abort();
				return reply({});
			default:
				throw new Error(`Unexpected request: ${path}`);
		}
	};
	const fetchMock = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(respond, { preconnect: fetch.preconnect }),
	);
	try {
		runFolderTasks(
			import.meta.dir,
			{ projectId: "project-1", workspaceId: "w", appId: "app-1" },
			() => [
				{ executor: "tedi", label: "Tedi", model: "small", chatOnly: false },
			],
			controller.signal,
			{ openRuns: { read: () => open, write: (runs) => (open = runs) } },
		);
		expect(await settled.promise).toMatchObject({
			outcome: "cancelled",
			summary: "Stopped from the task.",
		});
		expect(chatCalls).toEqual([
			["start", "turn-1"],
			["stop", "turn-1"],
		]);
		expect(ended[0]).toEqual(["attempt-1", "cancelled"]);
	} finally {
		controller.abort();
		fetchMock.mockRestore();
	}
}, 10_000);

test("a coding app gets the task it follows, then a follow-up with its first answer", async () => {
	const folder = await mkdtemp(join(tmpdir(), "tedix-follow-up-"));
	const command = join(folder, "claude");
	// Answers with the prompt it got.
	await writeFile(
		command,
		`#!${process.execPath}\nconsole.log(JSON.stringify({ result: "ANSWER " + process.argv[3] }));\n`,
	);
	await chmod(command, 0o755);
	const earlierId = "0f0e0d0c-1111-4222-8333-444455556666";
	const controller = new AbortController();
	const settled = Promise.withResolvers<{ outcome: string; summary: string }>();
	let sent = false;
	const applied: string[] = [];
	const respond = async (
		url: Parameters<typeof fetch>[0],
		init?: RequestInit,
	) => {
		const path = String(url).replace("http://localhost:8790/rpc/", "");
		const { json } = JSON.parse(String(init?.body));
		const reply = (value: unknown) => Response.json({ json: value });
		switch (path) {
			case "workItems/list":
				return reply({
					data: [
						{
							...task,
							description: `This follows [an earlier task](/work/items/${earlierId}), which is finished.`,
							executorId: "claude-code",
						},
					],
				});
			case "externalAgentIdentity/openOwnerHostSession":
				return reply({ session: { id: "session-1" } });
			case "workItems/startAttempt":
				return reply({ attempt: { id: "attempt-1" } });
			case "workItems/getById":
				expect(json.id).toBe(earlierId);
				return reply({
					workItem: { title: "Count the boxes", description: null },
				});
			case "workItems/listAttempts":
				return reply({ data: [{ outcome: "succeeded", summary: "9 boxes" }] });
			case "workItems/appendAttemptSteps": {
				applied.push(...json.appliedMessageIds);
				const pending = sent
					? []
					: [{ id: "m1", kind: "follow_up", body: "Now the lids" }];
				sent = true;
				return reply({ pending });
			}
			case "workItems/settleAttempt":
				settled.resolve(json);
				controller.abort();
				return reply({});
			default:
				throw new Error(`Unexpected request: ${path}`);
		}
	};
	const fetchMock = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(respond, { preconnect: fetch.preconnect }),
	);
	try {
		runFolderTasks(
			folder,
			{ projectId: "project-1", workspaceId: "w", appId: "app-1" },
			() => [{ executor: "claude-code", label: "Claude Code", command }],
			controller.signal,
		);
		const { outcome, summary } = await settled.promise;
		expect(outcome).toBe("succeeded");
		for (const part of ["Count the boxes", "9 boxes", "ANSWER", "Now the lids"])
			expect(summary).toContain(part);
		expect(applied).toEqual(["m1"]);
	} finally {
		controller.abort();
		fetchMock.mockRestore();
		await rm(folder, { recursive: true, force: true });
	}
}, 10_000);

test("a task's result is OpenCode's last message, not the files it opened", () => {
	const event = (type: string, messageID: string, part: object) =>
		JSON.stringify({ type, part: { messageID, ...part } });
	expect(
		openCodeAnswer(
			[
				event("text", "m1", { text: "I'll look at the order first." }),
				event("tool_use", "m1", { state: { output: "Received: 9 boxes" } }),
				event("text", "m2", { text: "Three boxes are missing." }),
				"a line that is not an event",
			].join("\n"),
		).text,
	).toBe("Three boxes are missing.");
	expect(
		openCodeAnswer('{"type":"retry","error":{"message":"The model stopped"}}'),
	).toEqual({ text: "", error: "The model stopped" });
});
