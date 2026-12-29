import { afterEach, expect, test } from "bun:test";
import {
	type HandedJob,
	handoffRequest,
	macHandoff,
	type OpenFolder,
} from "./mac-handoff";

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

const folder: OpenFolder = {
	name: "site",
	target: { workspaceId: "w", projectId: "p", appId: "a" },
	sources: [
		{ executor: "local-model", label: "small in Ollama" },
		{ executor: "tedi", label: "Tedi" },
		{ executor: "claude-code", label: "Claude Code on this Mac" },
	],
};

function server(run: () => object | undefined) {
	const calls: { path: string; input: Record<string, unknown> }[] = [];
	globalThis.fetch = (async (url: string, init: RequestInit) => {
		const path = String(url).split("/rpc/")[1]!;
		calls.push({ path, input: JSON.parse(String(init.body)).json });
		const current = run();
		return Response.json({
			json:
				path === "workItems/listAttempts"
					? { data: current ? [current] : [] }
					: { id: "job-1", version: 1 },
		});
	}) as unknown as typeof fetch;
	return calls;
}

test("a job goes to the agent the person named and its end is told once", async () => {
	let run: object | undefined;
	const calls = server(() => run);
	const ended: HandedJob[] = [];
	const done = Promise.withResolvers<void>();
	const handoff = macHandoff(
		() => folder,
		(job) => {
			ended.push(job);
			done.resolve();
		},
		5,
	);
	// Nobody named: ask, and post nothing.
	expect(await handoff.start("Fix the title", "")).toEqual({
		missing: "Who should do it: Tedi or Claude Code?",
	});
	expect(calls).toEqual([]);

	await handoff.start("Fix the title", "claude");
	expect(calls[0]!.input).toMatchObject({
		title: "Fix the title",
		projectId: "p",
		executorReference: { type: "external_agent", id: "claude-code" },
	});
	expect(calls[1]!.path).toBe("workItems/accept");
	expect(handoff.jobs()[0]!.state).toBe("waiting");
	run = {
		runtimeState: "finished",
		outcome: "succeeded",
		summary: "Title fixed.",
	};
	await done.promise;
	await Bun.sleep(30);
	expect(ended).toMatchObject([{ state: "done", answer: "Title fixed." }]);
	handoff.close();
});

test("stop takes back a job that waits and stops one that runs", async () => {
	let run: object | undefined;
	const calls = server(() => run);
	const handoff = macHandoff(
		() => folder,
		() => {},
		5,
	);
	await handoff.start("One", "Tedi");
	await handoff.stop("job-1");
	expect(calls.at(-1)!.path).toBe("workItems/cancel");
	expect(handoff.jobs()[0]!.state).toBe("stopped");

	run = { runtimeState: "running", outcome: null, summary: null };
	await handoff.start("Two", "Tedi");
	await handoff.stop("job-1");
	expect(calls.map(({ path }) => path)).toContain("workItems/stopAttempt");
	handoff.close();
});

test("a sentence that names an agent of this Mac is a job for it", () => {
	const agents = ["Tedi", "Claude Code", "Codex"];
	const said = (text: string) => handoffRequest(text, agents);
	expect(said("Ask Codex to fix the title.")).toEqual({
		do: "start",
		who: "Codex",
		job: "fix the title.",
	});
	expect(said("Claude, add a test for the login")).toMatchObject({
		who: "Claude",
		job: "add a test for the login",
	});
	expect(said("have claude code update the readme")).toMatchObject({
		who: "claude code",
		job: "update the readme",
	});
	expect(said("Lass Codex die Tests reparieren")).toMatchObject({
		who: "Codex",
		job: "die Tests reparieren",
	});
	expect(said("What is Codex doing?")).toEqual({ do: "status", who: "Codex" });
	expect(said("Stoppe Claude")).toEqual({ do: "stop", who: "Claude" });
	for (const other of [
		"Open Codex",
		"Ask Devin to fix the title",
		"What is Codex?",
		"Let me see the title",
	])
		expect(said(other)).toBeUndefined();
	expect(handoffRequest("Ask Codex to fix it", [])).toBeUndefined();
});
