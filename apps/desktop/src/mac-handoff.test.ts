import { afterEach, expect, test } from "bun:test";
import type { MacAccount } from "./mac-cloud";
import { cloudPlace, jobOwner } from "./mac-cloud-jobs";
import { inGerman } from "./mac-german";
import {
	answerHandoff,
	folderPlace,
	type HandedJob,
	handoffRequest,
	type JobOwner,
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

const onThisMac = () => jobOwner("local");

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
		onThisMac,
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
		onThisMac,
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
		onThisMac,
		5,
	);
	await handoff.start(ask("Tedi", "x"));
	await handoff.start(ask("Tedi", "x"));
	await answerHandoff(handoff, { do: "stop" });
	expect(stopped).toEqual(["job-2"]);
});

function handoffRace(
	heldPath: "create" | "accept",
	failure?: { at: string; error: Error; afterWrite?: boolean },
) {
	const owner = { account: "alice@example.com", organization: "acme" };
	let currentOwner: JobOwner | undefined = owner;
	const dispositions = new Map<string, string>();
	const calls: string[] = [];
	const entered = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<void>();
	const handoff = macHandoff(
		(request) => {
			const place = folderPlace(folder, request, () => {});
			if ("missing" in place) return place;
			return {
				...place,
				call: async <T>(
					path: string,
					input: { id?: string; title?: string },
				) => {
					if (path === "workItems/listAttempts") return { data: [] } as T;
					const action = path.replace("workItems/", "");
					const id = (input.id ?? input.title)!;
					calls.push(`${action}:${id}`);
					if (id === "delayed" && action === heldPath) {
						entered.resolve();
						await reply.promise;
					}
					const rejection =
						id === "delayed" && failure?.at === action ? failure : undefined;
					if (rejection && !rejection.afterWrite) throw rejection.error;
					if (action === "create") dispositions.set(id, "proposed");
					if (action === "accept") dispositions.set(id, "accepted");
					if (action === "cancel") dispositions.set(id, "cancelled");
					if (rejection) throw rejection.error;
					return { id, version: 1 } as T;
				},
			};
		},
		() => {},
		() => currentOwner,
		60_000,
	);
	return {
		handoff,
		say: (text: string) =>
			answerHandoff(handoff, handoffRequest(text, ["Tedi", "Claude Code"])!),
		calls,
		dispositions,
		entered: entered.promise,
		release: () => reply.resolve(),
		switchTo: (next?: JobOwner) => {
			currentOwner = next;
		},
		owner,
	};
}

test("named stop cancels both older jobs and the delayed create, leaving another agent alone", async () => {
	const { handoff, say, calls, dispositions, entered, release } =
		handoffRace("create");
	await say("Ask Tedi to do one");
	await say("Ask Tedi to do two");
	await say("Ask Claude to do other");
	const start = say("Ask Tedi to delayed");
	await entered;
	// "The job" is the one being posted, and a repeat sends nothing more.
	const generic = say("Stop the job");
	const stop = say("Stop Tedi");
	expect(calls.slice(-1)).toEqual(["create:delayed"]);
	release();
	expect((await generic).text).toBe("Stopping Tedi.");
	expect((await stop).text).toBe("Stopping Tedi.");
	expect((await start).text).toBe("Tedi was stopped: delayed");
	expect(calls.filter((call) => call.startsWith("create:"))).toEqual([
		"create:do one",
		"create:do two",
		"create:do other",
		"create:delayed",
	]);
	expect(calls.filter((call) => call.startsWith("accept:"))).toEqual([
		"accept:do one",
		"accept:do two",
		"accept:do other",
	]);
	expect(calls.filter((call) => call.startsWith("cancel:")).sort()).toEqual([
		"cancel:delayed",
		"cancel:do one",
		"cancel:do two",
	]);
	expect(calls).toHaveLength(10);
	expect(Object.fromEntries(dispositions)).toEqual({
		"do one": "cancelled",
		"do two": "cancelled",
		"do other": "accepted",
		delayed: "cancelled",
	});
	expect(handoff.jobs().map(({ state }) => state)).toEqual([
		"stopped",
		"waiting",
		"stopped",
		"stopped",
	]);
});

test.each([
	{
		reason: "lost create reply",
		failure: {
			at: "create",
			error: new TypeError("Connection lost"),
			afterWrite: true,
		},
		disposition: "proposed",
	},
	{
		reason: "cancel denied",
		failure: { at: "cancel", error: new OsCallError("FORBIDDEN", "No.") },
		disposition: "proposed",
	},
	{
		reason: "lost cancel reply",
		failure: {
			at: "cancel",
			error: new TypeError("Connection lost"),
			afterWrite: true,
		},
		disposition: "cancelled",
	},
	{
		reason: "account switch",
		next: { account: "bob@example.com", organization: "acme" },
		disposition: "proposed",
	},
	{
		reason: "organization switch",
		next: { account: "alice@example.com", organization: "other" },
		disposition: "proposed",
	},
	{ reason: "sign-out", next: undefined, disposition: "proposed" },
])(
	"named stop reports uncertainty without acceptance or retry after $reason",
	async (scenario) => {
		const { say, calls, dispositions, entered, release, switchTo, owner } =
			handoffRace(
				"create",
				"failure" in scenario ? scenario.failure : undefined,
			);
		const start = say("Ask Tedi to delayed");
		await entered;
		const stop = say("Stop Tedi");
		const repeated = say("Stop Tedi");
		if ("next" in scenario) {
			switchTo(scenario.next);
			expect((await say("Stop Tedi")).text).toBe("Tedi has no job to stop.");
		}
		release();
		const status =
			"Tedi may not have been stopped: delayed\nLook on the Work page before you ask again.";
		if ("next" in scenario) {
			expect((await stop).text).not.toContain("delayed");
			expect((await start).text).toContain("Do not ask for the job again.");
			switchTo(owner);
		} else {
			expect((await stop).text).toBe(status);
			expect((await start).text).toBe(status);
			expect((await repeated).text).toBe(status);
		}
		await repeated;
		expect((await say("What is Tedi doing?")).text).toBe(status);
		expect((await say("Stop Tedi")).text).toBe(status);
		expect(inGerman(status)).toBe(
			"Tedi wurde möglicherweise nicht angehalten: delayed\nSieh auf der Work-Seite nach, bevor du noch einmal fragst.",
		);
		expect(calls).toEqual(
			"failure" in scenario && scenario.failure?.at === "cancel"
				? ["create:delayed", "cancel:delayed"]
				: ["create:delayed"],
		);
		expect(dispositions.get("delayed")).toBe(scenario.disposition);
	},
);

test.each(["CONFLICT", "FORBIDDEN"])(
	"a late %s accept cannot tell the person to start a stopped job",
	async (code) => {
		const { handoff, say, calls, dispositions, entered, release } = handoffRace(
			"accept",
			{ at: "accept", error: new OsCallError(code, "No.") },
		);
		const start = say("Ask Tedi to delayed");
		await entered;
		await say("Stop the job");
		release();
		const stopped = "Tedi was stopped: delayed";
		expect((await start).text).toBe(stopped);
		const { text } = await say("Was macht Tedi?");
		expect(text).toBe(stopped);
		expect(inGerman(text)).toBe("Tedi wurde angehalten: delayed");
		expect(handoff.jobs()[0]!.state).toBe("stopped");
		expect(handoff.jobs()[0]!.held).toBeUndefined();
		expect(calls).toEqual([
			"create:delayed",
			"accept:delayed",
			"cancel:delayed",
		]);
		expect(dispositions.get("delayed")).toBe("cancelled");
	},
);

test.each(["cancel", "accept"])(
	"a lost cancel reply and a refused accept never offer to start the job (%s replies first)",
	async (first) => {
		const held = {
			accept: Promise.withResolvers<void>(),
			cancel: Promise.withResolvers<void>(),
		};
		const calls: string[] = [];
		const handoff = macHandoff(
			(request) => {
				const place = folderPlace(folder, request, () => {});
				if ("missing" in place) return place;
				return {
					...place,
					call: async <T>(path: string) => {
						if (path === "workItems/listAttempts") return { data: [] } as T;
						const action = path.replace("workItems/", "");
						calls.push(action);
						if (action === "accept") {
							await held.accept.promise;
							throw new OsCallError("CONFLICT", "Cancelled.");
						}
						if (action === "cancel") {
							await held.cancel.promise;
							throw new TypeError("Connection lost");
						}
						return { id: "job-1", version: 1 } as T;
					},
				};
			},
			() => {},
			onThisMac,
			60_000,
		);
		const say = async (text: string) =>
			(await answerHandoff(handoff, handoffRequest(text, ["Tedi"])!)).text;
		const start = say("Ask Tedi to x");
		await Bun.sleep(0);
		const stops = [say("Stop Tedi"), say("Stop the job")];
		await Bun.sleep(0);
		held[first as keyof typeof held].resolve();
		await Bun.sleep(0);
		expect(await say("What is Tedi doing?")).not.toContain("start it");
		held.accept.resolve();
		held.cancel.resolve();
		const unsure =
			"Tedi may not have been stopped: x\nLook on the Work page before you ask again.";
		expect(await Promise.all([start, ...stops])).toEqual([
			unsure,
			unsure,
			unsure,
		]);
		expect(await say("Stop Tedi")).toBe(unsure);
		expect(await say("What is Tedi doing?")).toBe(unsure);
		expect(calls).toEqual(["create", "accept", "cancel"]);
		expect(handoff.jobs().map(({ state }) => state)).toEqual([
			"stop_unconfirmed",
		]);
	},
);

test("a named stop reports every job it did not stop", async () => {
	const { say, calls, entered, release } = handoffRace("create", {
		at: "create",
		error: new OsCallError("FORBIDDEN", "No."),
	});
	await say("Ask Tedi to one");
	const start = say("Ask Tedi to delayed");
	await entered;
	const stop = say("Stop Tedi");
	release();
	// Refused: there is no such job, so nothing is "stopping". The older one was.
	const refused = "Tedi did not get the job: delayed\nNo.";
	expect((await stop).text).toBe(refused);
	expect((await start).text).toBe("Tedix did not do that: No.");
	expect(inGerman(refused)).toBe(
		"Tedi hat den Auftrag nicht bekommen: delayed\nNo.",
	);
	expect(calls).toEqual([
		"create:one",
		"accept:one",
		"create:delayed",
		"cancel:one",
	]);
});

test("a named stop reports a refused and a lost cancellation together", async () => {
	const handoff = macHandoff(
		(request) => {
			const place = folderPlace(folder, request, () => {});
			if ("missing" in place) return place;
			return {
				...place,
				call: async <T>(
					path: string,
					input: { id?: string; title?: string },
				) => {
					if (path === "workItems/cancel")
						throw input.id === "old"
							? new OsCallError("FORBIDDEN", "No.")
							: new TypeError("Connection lost");
					return { id: input.title, version: 1, data: [] } as T;
				},
			};
		},
		() => {},
		onThisMac,
		60_000,
	);
	await handoff.start(ask("Tedi", "old"));
	await handoff.start(ask("Tedi", "new"));
	const { text } = await answerHandoff(handoff, { do: "stop", who: "Tedi" });
	const unsure = "Look on the Work page before you ask again.";
	expect(text).toBe(
		`Tedi may not have been stopped: new\n${unsure}\nTedi may not have been stopped: old\nTedix did not do that: No.`,
	);
	expect(inGerman(text)).toBe(
		"Tedi wurde möglicherweise nicht angehalten: new\nSieh auf der Work-Seite nach, bevor du noch einmal fragst.\nTedi wurde möglicherweise nicht angehalten: old\nTedix hat das nicht getan: No.",
	);
	expect(handoff.jobs().map(({ state }) => state)).toEqual([
		"stop_unconfirmed",
		"stop_unconfirmed",
	]);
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
		() => jobOwner(account()),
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

test("a job is told, opened and stopped only for who handed it over", async () => {
	const person = (email: string, org: string): MacAccount => ({
		session: {} as Electron.Session,
		page: `https://${org}.os.tedix.dev/workspace/w1`,
		email,
	});
	const alice = person("alice@example.com", "acme");
	const elsewhere = person("alice@example.com", "other");
	const bob = person("bob@example.com", "acme");
	// Nothing announces a switch: only the next look at the account sees it.
	let account = alice;
	let run: object | undefined;
	let held: ReturnType<typeof Promise.withResolvers<void>> | undefined;
	const paths: string[] = [];
	const told: string[] = [];
	const shown: string[] = [];
	const send = (async (_: unknown, _origin: string, path: string) => {
		paths.push(path);
		if (path === "workItems/listAttempts") {
			const current = run;
			await held?.promise;
			return { data: current ? [current] : [] };
		}
		return { id: "job-1", version: 1, data: [], items: [], workspace: {} };
	}) as typeof osCall;
	const handoff = macHandoff(
		(request) =>
			cloudPlace(
				() => account,
				request,
				(path, organization) => shown.push(organization + path),
				send,
			),
		(job) => told.push(job.title),
		() => jobOwner(account),
		60_000,
	);
	const say = async (text: string) =>
		(await answerHandoff(handoff, handoffRequest(text, ["Tedi"])!)).text;
	await say("Ask Tedi to read the secret plan");

	// The account changes while a status read is on its way.
	held = Promise.withResolvers<void>();
	run = { runtimeState: "finished", outcome: "succeeded", summary: "Secret." };
	const late = say("What is it doing?");
	await Bun.sleep(0);
	account = bob;
	held.resolve();
	expect((await late).toLowerCase()).not.toContain("secret");
	expect(told).toEqual([]);

	// The job has ended and is remembered. Nobody else gets it.
	const before = paths.length;
	for (const other of [bob, "signed-out", "local", elsewhere] as const) {
		account = other as MacAccount;
		expect(await say("What is it doing?")).toBe("There is no job from here.");
		expect(await say("Stop the job")).toBe("There is no job to stop.");
		expect(await handoff.check("job-1")).toBeUndefined();
	}
	account = bob;
	handoff.show("job-1");
	expect(shown).toEqual([]);
	expect(paths.length).toBe(before);

	// The same person in another organization opens it where it was posted.
	account = elsewhere;
	handoff.show("job-1");
	expect(shown).toEqual(["https://acme.os.tedix.dev/work/items/job-1"]);

	account = alice;
	expect(await say("What is it doing?")).toBe(
		"Tedi is done: read the secret plan\nSecret.",
	);
});

test("a job is not posted once someone else is here", async () => {
	let account = "alice";
	const paths: string[] = [];
	const handoff = macHandoff(
		async () => {
			account = "bob";
			return {
				where: "project Website",
				agent: { label: "Tedi", reference: { type: "tedi", id: "tedi" } },
				filing: { projectId: "p" },
				job: "x",
				show: () => {},
				call: async <T>(path: string) => {
					paths.push(path);
					return {} as T;
				},
			};
		},
		() => {},
		() => ({ account, organization: "https://acme.os.tedix.dev" }),
	);
	await handoff.start(ask("Tedi", "x"));
	expect(paths).toEqual([]);
});

test("a switch while a job is being posted never asks for it again", async () => {
	const person = (email: string, org: string): MacAccount => ({
		session: {} as Electron.Session,
		page: `https://${org}.os.tedix.dev/workspace/w1`,
		email,
	});
	const alice = person("alice@example.com", "acme");
	const held =
		"Tedi has not started yet: read the secret plan\nPosted, but not started. Open it to start it";
	const unsure = "Tedi may or may not have the job: read the secret plan\n";
	const working = "Tedi is working on it: read the secret plan";
	const cases = [
		{ to: person("bob@example.com", "acme"), back: held, accepts: 0 },
		{ to: "signed-out" as const, back: held, accepts: 0 },
		{ to: "local" as const, back: held, accepts: 0 },
		// The same person: the job is accepted where it was posted.
		{ to: person("alice@example.com", "other"), back: working, accepts: 1 },
		{ to: undefined, back: working, accepts: 1 },
		{
			to: "signed-out" as const,
			fail: new TypeError("connection lost"),
			back: unsure,
			accepts: 0,
		},
		{
			to: "local" as const,
			fail: new OsCallError("FORBIDDEN", "Not for you."),
			back: "Tedi did not get the job: read the secret plan\nNot for you.",
			accepts: 0,
		},
	];
	for (const { to, fail, back, accepts } of cases) {
		let account: MacAccount = alice;
		const reply = Promise.withResolvers<void>();
		const posting = Promise.withResolvers<void>();
		const sent: string[] = [];
		const send = (async (_: unknown, origin: string, path: string) => {
			sent.push(`${origin} ${path}`);
			if (path === "workItems/create") {
				posting.resolve();
				await reply.promise;
				if (fail) throw fail;
			}
			const run = { runtimeState: "running", outcome: null, summary: null };
			return {
				id: "job-1",
				version: 1,
				data: sent.some((call) => call.endsWith("/accept")) ? [run] : [],
				items: [],
				workspace: { name: "Team" },
			};
		}) as typeof osCall;
		const handoff = macHandoff(
			(request) =>
				cloudPlace(
					() => account,
					request,
					() => {},
					send,
				),
			() => {},
			() => jobOwner(account),
			60_000,
		);
		const say = (text: string) =>
			answerHandoff(handoff, handoffRequest(text, ["Tedi"])!);

		const start = say("Ask Tedi to read the secret plan");
		await posting.promise;
		// Still on its way: asking how it is going must not say there is none.
		expect((await say("What is it doing?")).text).toStartWith(unsure);
		account = to ?? alice;
		reply.resolve();
		const { text, job } = await start;
		if (to) {
			expect(text).toContain("Do not ask for the job again.");
			expect(text).not.toContain("secret");
			expect(job).toBeUndefined();
		}
		account = alice;
		expect((await say("What is it doing?")).text).toStartWith(back);
		const count = (path: string) =>
			sent.filter((call) => call.endsWith(` workItems/${path}`)).length;
		expect([count("create"), count("accept")]).toEqual([1, accepts]);
		expect(count("cancel") + count("stopAttempt")).toBe(0);
		expect(sent.every((call) => call.startsWith("https://acme."))).toBe(true);
	}
});
