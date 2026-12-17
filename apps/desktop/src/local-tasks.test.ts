import { afterEach, expect, mock, test } from "bun:test";

mock.module("./log", () => ({ log: () => {} }));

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
