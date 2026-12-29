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
