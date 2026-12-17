import { afterEach, expect, mock, spyOn, test } from "bun:test";

const log = mock<(line: string) => void>();
mock.module("./log", () => ({ log }));

const { runFolderTasks } = await import("./local-tasks");

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

type Item = {
	id: string;
	executorType: string;
	executorId: string;
	dispatchState: string;
};

test("starts a ready task that sits past the first 50 accepted tasks", async () => {
	const items: Item[] = [
		...Array.from({ length: 60 }, (_, index) => ({
			id: `waiting-${index}`,
			executorType: "external_agent",
			executorId: "claude-code",
			dispatchState: "waiting",
		})),
		{
			id: "ready-task",
			executorType: "external_agent",
			executorId: "claude-code",
			dispatchState: "ready",
		},
	];
	const controller = new AbortController();
	const started: string[] = [];
	let listInput: Record<string, unknown> | undefined;
	globalThis.fetch = (async (url: string, init: RequestInit) => {
		const { json } = JSON.parse(String(init.body)) as {
			json: Record<string, unknown>;
		};
		if (String(url).endsWith("/workItems/list")) {
			listInput = json;
			const executors = json.executor as string[];
			const matching = items.filter(
				(item) =>
					item.executorType === json.executorType &&
					executors.includes(item.executorId) &&
					(!json.dispatchReadyOnly || item.dispatchState === "ready"),
			);
			return Response.json({
				json: { data: matching.slice(0, json.limit as number) },
			});
		}
		if (String(url).endsWith("/externalAgentIdentity/openOwnerHostSession"))
			return Response.json({ json: { session: { id: "session-1" } } });
		started.push(json.id as string);
		controller.abort();
		return Response.json({ json: { message: "stop" } }, { status: 500 });
	}) as unknown as typeof fetch;

	runFolderTasks(
		"/tmp/folder",
		{ workspaceId: "w", projectId: "p", appId: "a" },
		[{ executor: "claude-code", label: "Claude Code", command: "claude" }],
		controller.signal,
	);
	await new Promise((resolve) => setTimeout(resolve, 200));
	controller.abort();

	expect(listInput).toMatchObject({
		projectId: "p",
		executorType: "external_agent",
		executor: ["claude-code"],
		dispatchReadyOnly: true,
	});
	expect(started).toEqual(["ready-task"]);
});
const task = {
	id: "task-1",
	title: "Test folder task",
	description: null,
	disposition: "accepted",
	executorId: "local-api-openai",
	executorType: "external_agent",
	dispatchState: "ready",
};

test.each([
	[
		"externalAgentIdentity/openOwnerHostSession",
		"local tasks: task task-1 did not start: Request refused",
	],
	[
		"workItems/startAttempt",
		"local tasks: task task-1 did not start: Request refused",
	],
	[
		"workItems/settleAttempt",
		"local tasks: could not save the result of task task-1: Request refused",
	],
])(
	"reports a failure from %s at the right stage",
	async (failure, expected) => {
		const controller = new AbortController();
		const reported = Promise.withResolvers<string>();
		log.mockReset();
		log.mockImplementation((line) => {
			if (line.endsWith("Request refused")) reported.resolve(line);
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
				[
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

			expect(await reported.promise).toBe(expected);
			expect(log.mock.calls.flat()).toEqual(
				failure === "workItems/settleAttempt"
					? ["local tasks: local-api-openai started task task-1", expected]
					: [expected],
			);
		} finally {
			controller.abort();
			fetchMock.mockRestore();
		}
	},
);
