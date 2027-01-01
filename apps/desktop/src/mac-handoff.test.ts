import { afterEach, expect, test } from "bun:test";
import { cloudPlace } from "./mac-cloud-jobs";
import {
	answerHandoff,
	folderPlace,
	type HandedJob,
	handoffRequest,
	macHandoff,
	type OpenFolder,
} from "./mac-handoff";
import { OsCallError, type osCall } from "./os-call";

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

const ask = (who: string, job: string) => ({ do: "start" as const, who, job });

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
		(request) => folderPlace(folder, request, () => {}),
		(job) => {
			ended.push(job);
			done.resolve();
		},
		5,
	);
	// Nobody named: ask, and post nothing.
	expect(await handoff.start(ask("", "Fix the title"))).toEqual({
		missing: "Who should do it: Tedi or Claude Code?",
	});
	expect(calls).toEqual([]);

	await handoff.start(ask("claude", "Fix the title"));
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
});

test("stop takes back a job that waits and stops one that runs", async () => {
	let run: object | undefined;
	const calls = server(() => run);
	const handoff = macHandoff(
		(request) => folderPlace(folder, request, () => {}),
		() => {},
		5,
	);
	await handoff.start(ask("Tedi", "One"));
	await handoff.stop("job-1");
	expect(calls.at(-1)!.path).toBe("workItems/cancel");
	expect(handoff.jobs()[0]!.state).toBe("stopped");

	run = { runtimeState: "running", outcome: null, summary: null };
	await handoff.start(ask("Tedi", "Two"));
	await handoff.stop("job-1");
	expect(calls.map(({ path }) => path)).toContain("workItems/stopAttempt");
});

test("stop the job leaves the older job alone", async () => {
	let created = 0;
	const stopped: string[] = [];
	const handoff = macHandoff(
		() => ({
			where: "folder site",
			agent: { label: "Tedi", reference: { type: "tedi", id: "tedi" } },
			filing: { projectId: "p" },
			job: "x",
			show: () => {},
			call: async <T>(path: string, input: { id?: string }) => {
				if (path === "workItems/cancel") stopped.push(input.id!);
				const id = path === "workItems/create" ? `job-${++created}` : "";
				return { id, version: 1, data: [] } as T;
			},
		}),
		() => {},
		5,
	);
	await handoff.start(ask("Tedi", "x"));
	await handoff.start(ask("Tedi", "x"));
	await answerHandoff(handoff, { do: "stop" });
	expect(stopped).toEqual(["job-2"]);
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
	// Corrections still reach the job, in English and German.
	expect(said("No, ask Codex to fix the footer")).toMatchObject({
		who: "Codex",
		job: "fix the footer",
	});
	expect(said("Nein. Stoppe Claude")).toEqual({ do: "stop", who: "Claude" });
	expect(said("Actually, Tedix, please stop Codex")).toEqual({
		do: "stop",
		who: "Codex",
	});
	for (const other of [
		"No, open Codex",
		"Open Codex",
		"Tedi, open Mail",
		"Ask Devin to fix the title",
		"What is Codex?",
		"Let me see the title",
	])
		expect(said(other)).toBeUndefined();
	expect(handoffRequest("Ask Codex to fix it", [])).toBeUndefined();
});

test("a sentence can name the project, and a question can leave out the agent", () => {
	const said = (text: string) => handoffRequest(text, ["Codex"]);
	expect(said("Ask Codex to fix the title in the Website project.")).toEqual({
		do: "start",
		who: "Codex",
		job: "fix the title in the Website project.",
		project: { name: "Website", job: "fix the title" },
	});
	expect(
		said("Codex soll den Titel ändern im Projekt Web Seite"),
	).toMatchObject({ project: { name: "Web Seite", job: "den Titel ändern" } });
	expect(said("What is it doing?")).toEqual({ do: "status" });
	expect(said("Stop the job")).toEqual({ do: "stop" });
	expect(said("Stop")).toBeUndefined();
});

/** Tedix Cloud with one page open and these answers. */
function cloud(answers: Record<string, unknown>, page = "/workspace/w1") {
	const calls: { path: string; input: object }[] = [];
	const account = () => ({
		session: {} as Electron.Session,
		page: `https://acme.os.tedix.dev${page}`,
		email: "person@example.com",
	});
	const send = (async (
		_: unknown,
		_origin: string,
		path: string,
		input: object,
	) => {
		calls.push({ path, input });
		const answer = answers[path];
		if (answer instanceof Error) throw answer;
		return answer ?? { data: [], items: [] };
	}) as typeof osCall;
	const handoff = macHandoff(
		(request) => cloudPlace(account, request, () => {}, send),
		() => {},
		5,
	);
	const say = (text: string) =>
		answerHandoff(handoff, handoffRequest(text, ["Tedi", "Codex"])!);
	return { calls, say };
}
const posted = { "workItems/create": { id: "job-1", version: 1 } };

test("a job in Tedix Cloud goes to the only project of the open workspace", async () => {
	const { calls, say } = cloud({
		...posted,
		"osWorkspaces/work/listProjects": { items: [{ projectId: "p1" }] },
		"projects/list": { data: [{ id: "p1", name: "Website" }] },
	});
	expect(await say("Ask Tedi to fix the title")).toEqual({
		text: "Tedi has the job: fix the title\nIn project Website.",
		job: "job-1",
	});
	expect(calls.find(({ path }) => path === "workItems/create")!.input).toEqual({
		title: "fix the title",
		executorReference: { type: "tedi", id: "tedi" },
		projectId: "p1",
	});
	expect((await say("What is it doing?")).text).toBe(
		"Tedi has not started yet: fix the title",
	);
});

test("nothing is posted when no computer can take it or the project is unknown", async () => {
	const workspace = {
		...posted,
		"osWorkspaces/workspaces/get": { workspace: { id: "w1", name: "Team" } },
	};
	const lane = { executor: "codex", running: true, stale: true };
	const none = cloud({
		...workspace,
		"dispatcherHealth/list": { data: [lane] },
	});
	expect((await none.say("Ask Codex to fix it")).text).toStartWith(
		"No computer that runs Codex is connected",
	);
	expect((await none.say("Ask Tedi to fix it in project Moon")).text).toBe(
		"I can't find a project named “Moon”.",
	);
	expect(none.calls.map(({ path }) => path)).not.toContain("workItems/create");

	const ready = cloud({
		...workspace,
		"dispatcherHealth/list": { data: [{ ...lane, stale: false }] },
		"workItems/accept": new OsCallError("FORBIDDEN", "No."),
	});
	expect((await ready.say("Ask Codex to fix it")).text).toBe(
		"Posted. An owner or admin has to accept it before it starts: fix it\nIn workspace Team.",
	);
});
