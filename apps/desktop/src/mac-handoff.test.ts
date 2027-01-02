import { afterEach, expect, test } from "bun:test";
import type { MacAccount } from "./mac-cloud";
import { cloudPlace, jobOwner } from "./mac-cloud-jobs";
import { inGerman, joinAnswers, shorten, unmarked } from "./mac-german";
import {
	answerHandoff,
	folderPlace,
	type HandedJob,
	handoffNews,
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

/** Runtime states Tedix counts as a run still going. */
const ACTIVE = ["queued", "running", "paused", "retrying"];
type Run = { id?: string; runtimeState: string };

function handoffRace(
	heldPath: "create" | "accept",
	failure?: { at: string; error: Error; afterWrite?: boolean },
	pollMs = 60_000,
) {
	/** The newest run of each job, and what the person was told unasked. */
	const runs = new Map<string, object>();
	const told: string[] = [];
	const failing = { now: failure };
	const owner = { account: "alice@example.com", organization: "acme" };
	let currentOwner: JobOwner | undefined = owner;
	const dispositions = new Map<string, string>();
	const calls: string[] = [];
	/** Jobs for which Tedix starts no more runs. */
	const limited = new Set<string>();
	/** Jobs whose run lease, or hold, has lapsed by the server's own clock. */
	const lapsed = new Set<string>();
	/** Attempts Tedix took a stop for: one each, and only the newest. */
	const stops = new Set<string>();
	/** Runs once as the next stop or cancel reaches Tedix, after the Mac's read. */
	const beforeWrite: { now?: () => unknown } = {};
	/** The words Tedix refuses a stop or cancel with. */
	const wording = { now: "Refused." };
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
					input: { id?: string; title?: string; attemptId?: string },
				) => {
					if (currentOwner?.account !== owner.account)
						throw Error("Another account is signed in.");
					const action = path.replace("workItems/", "");
					const id = (input.id ?? input.title)!;
					if (action === "listAttempts") {
						const run = runs.get(id);
						return { data: run ? [run] : [] } as T;
					}
					if (action === "getById")
						return {
							workItem: { disposition: dispositions.get(id) },
							readiness: limited.has(id) ? { attemptLimitReached: true } : {},
						} as T;
					calls.push(`${action}:${id}`);
					if (id === "delayed" && action === heldPath) {
						entered.resolve();
						await reply.promise;
					}
					const rejection =
						id === "delayed" && failing.now?.at === action
							? failing.now
							: undefined;
					if (rejection && !rejection.afterWrite) throw rejection.error;
					if (action === "stopAttempt" || action === "cancel") {
						const arrive = beforeWrite.now;
						delete beforeWrite.now;
						await arrive?.();
					}
					// The server's guards: a run is live while it has not ended and its
					// lease or hold lasts, paused (stored as waiting) included. Only a
					// live run takes a stop, one for each Attempt, and it blocks cancel.
					const newest = runs.get(id) as Run | undefined;
					const isLive =
						!!newest && ACTIVE.includes(newest.runtimeState) && !lapsed.has(id);
					const named = input.attemptId!;
					if (
						(action === "cancel" && isLive) ||
						(action === "stopAttempt" &&
							(!isLive || named !== newest.id || stops.has(named)))
					)
						throw new OsCallError("CONFLICT", wording.now);
					if (action === "stopAttempt") stops.add(named);
					if (action === "create") dispositions.set(id, "proposed");
					if (action === "accept") dispositions.set(id, "accepted");
					if (action === "cancel") dispositions.set(id, "cancelled");
					if (rejection) throw rejection.error;
					return { id, version: 1 } as T;
				},
			};
		},
		(job) => told.push(`${job.state}:${job.title}`),
		() => currentOwner,
		pollMs,
	);
	return {
		handoff,
		runs,
		told,
		failing,
		say: (said: string | ReturnType<typeof ask>) =>
			answerHandoff(
				handoff,
				typeof said === "string"
					? handoffRequest(said, ["Tedi", "Claude Code"])!
					: said,
			),
		calls,
		dispositions,
		limited,
		lapsed,
		stops,
		beforeWrite,
		wording,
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
	await say(ask("Tedi", "do one"));
	await say(ask("Tedi", "do two"));
	await say(ask("Claude", "do other"));
	const start = say(ask("Tedi", "delayed"));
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

const UNSURE = "Look on the Work page before you ask again.";
const DENIED = "Tedix did not do that: No.";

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
		answer: DENIED,
		cancels: 2,
		disposition: "proposed",
	},
	{
		reason: "cancel lost on its way",
		failure: { at: "cancel", error: new TypeError("Connection lost") },
		cancels: 2,
		disposition: "proposed",
	},
	{
		reason: "account switch",
		next: { account: "bob@example.com", organization: "acme" },
		again: "Stopping Tedi.",
		cancels: 1,
		disposition: "cancelled",
	},
	{
		reason: "organization switch",
		next: { account: "alice@example.com", organization: "other" },
		again: "Stopping Tedi.",
		cancels: 1,
		disposition: "cancelled",
	},
	{
		reason: "sign-out",
		next: undefined,
		again: "Stopping Tedi.",
		cancels: 1,
		disposition: "cancelled",
	},
])(
	"named stop reports uncertainty and only a new stop cancels again after $reason",
	async (scenario) => {
		const { say, calls, dispositions, entered, release, switchTo, owner } =
			handoffRace(
				"create",
				"failure" in scenario ? scenario.failure : undefined,
			);
		const start = say(ask("Tedi", "delayed"));
		await entered;
		const stop = say("Stop Tedi");
		const repeated = say("Stop Tedi");
		if ("next" in scenario) {
			switchTo(scenario.next);
			expect((await say("Stop Tedi")).text).toBe("Tedi has no job to stop.");
		}
		release();
		const status = `Tedi may not have been stopped: delayed\n${scenario.answer ?? UNSURE}`;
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
		const again = await Promise.all([say("Stop Tedi"), say("Stop the job")]);
		expect(again.map(({ text }) => text)).toEqual(
			Array(2).fill(scenario.again ?? status),
		);
		expect(inGerman(status)).toBe(
			`Tedi wurde möglicherweise nicht angehalten: delayed\n${inGerman(scenario.answer ?? UNSURE)}`,
		);
		expect(calls).toEqual([
			"create:delayed",
			...Array(scenario.cancels ?? 0).fill("cancel:delayed"),
		]);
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
		const start = say(ask("Tedi", "delayed"));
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

test.each([
	["cancel", true],
	["accept", true],
	["cancel", false],
	["accept", false],
])(
	"a lost cancel reply and a refused accept never offer to start the job (%s replies first, cancelled: %s)",
	async (first, cancelled) => {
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
						if (path === "workItems/getById")
							return {
								workItem: { disposition: cancelled ? "cancelled" : "proposed" },
							} as T;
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
		const start = answerHandoff(handoff, ask("Tedi", "x")).then(
			({ text }) => text,
		);
		await Bun.sleep(0);
		const stops = [say("Stop Tedi"), say("Stop the job")];
		await Bun.sleep(0);
		held[first as keyof typeof held].resolve();
		await Bun.sleep(0);
		expect(await say("What is Tedi doing?")).not.toContain("start it");
		held.accept.resolve();
		held.cancel.resolve();
		const unsure = `Tedi may not have been stopped: x\n${UNSURE}`;
		const stopped = "Tedi was stopped: x";
		expect(await Promise.all([start, ...stops])).toEqual(
			cancelled
				? [stopped, "Stopping Tedi.", "Stopping Tedi."]
				: [unsure, unsure, unsure],
		);
		expect(calls).toEqual(["create", "accept", "cancel"]);
		expect(await say("What is Tedi doing?")).toBe(cancelled ? stopped : unsure);
		// A new stop cancels again only what Tedix still has open.
		expect(await say("Stop Tedi")).toBe(
			cancelled ? "Tedi has no job to stop." : unsure,
		);
		expect(calls.slice(3)).toEqual(cancelled ? [] : ["cancel"]);
	},
);

const denied = new OsCallError("FORBIDDEN", "No.");
const lost = new TypeError("Connection lost");
test.each([
	["denied", denied, DENIED],
	["lost", lost, UNSURE],
] as const)(
	"after a %s cancellation the job is still followed and a new stop reaches it",
	async (_, error, why) => {
		const setUp = async () => {
			const race = handoffRace("accept", { at: "cancel", error }, 5);
			race.release();
			await race.say(ask("Tedi", "delayed"));
			const said = async (text: string) => (await race.say(text)).text;
			expect(await said("Stop Tedi")).toBe(
				`Tedi may not have been stopped: delayed\n${why}`,
			);
			// Nothing is sent again unless the person asks.
			await Bun.sleep(30);
			expect(race.calls.slice(2)).toEqual(["cancel:delayed"]);
			expect(race.told).toEqual([]);
			race.failing.now = undefined;
			return { ...race, said };
		};
		const running = { id: "run", runtimeState: "running", outcome: null };
		const finished = {
			id: "run",
			runtimeState: "finished",
			outcome: "succeeded",
			summary: "Title fixed.",
		};
		const done = "Tedi is done: delayed\nTitle fixed.";

		const waits = await setUp();
		expect(await waits.said("Stop the job")).toBe("Stopping Tedi.");
		expect(waits.calls.slice(3)).toEqual(["cancel:delayed"]);
		expect(waits.dispositions.get("delayed")).toBe("cancelled");
		expect(waits.told).toEqual(["stopped:delayed"]);

		const runs = await setUp();
		runs.runs.set("delayed", running);
		expect(await runs.said("Stop Tedi")).toBe("Stopping Tedi.");
		expect(runs.calls.slice(3)).toEqual(["stopAttempt:delayed"]);
		// A retry ended by itself first: the refused stop says so, once.
		runs.runs.set("delayed", { ...running, id: "retry" });
		runs.failing.now = { at: "stopAttempt", error: denied };
		const stop = runs.said("Stop Tedi");
		runs.runs.set("delayed", { ...finished, id: "retry" });
		expect(await stop).toBe(done);
		await Bun.sleep(30);
		expect(runs.told).toEqual([]);

		const ends = await setUp();
		ends.runs.set("delayed", finished);
		await Bun.sleep(30);
		expect(ends.told).toEqual(["done:delayed"]);
		expect(await ends.said("What is Tedi doing?")).toBe(done);
		expect(await ends.said("Stop Tedi")).toBe("Tedi has no job to stop.");
		expect(ends.calls).toHaveLength(3);
	},
);

const live = (id: string, runtimeState = "running", more?: object) => ({
	id,
	runtimeState,
	outcome: null,
	summary: null,
	...more,
});
const ended = (id: string, outcome: string, summary: string) => ({
	id,
	runtimeState: "finished",
	outcome,
	summary,
});

/** One accepted job, with the watch reading it every few milliseconds. */
async function followed(failure?: Parameters<typeof handoffRace>[1]) {
	const race = handoffRace("accept", failure, 5);
	race.release();
	await race.say(ask("Tedi", "delayed"));
	return {
		...race,
		said: async (text: Parameters<typeof race.say>[0]) =>
			(await race.say(text)).text,
		/** What was sent after posting and accepting. */
		sent: () => race.calls.slice(2),
		run: async (next: object) => {
			race.runs.set("delayed", next);
			await Bun.sleep(40);
		},
	};
}

test.each([
	{ reply: "a refusal", failure: { at: "stopAttempt", error: denied } },
	{
		reply: "a lost reply",
		failure: { at: "stopAttempt", error: lost, afterWrite: true },
	},
	{ reply: "a confirmation", failure: undefined },
])("a stop is marked unconfirmed after $reply only", async ({ failure }) => {
	const { handoff, run } = await followed(failure);
	await run(live("one"));
	const ask = (ask: "stop" | "status") =>
		answerHandoff(handoff, { do: ask, who: "Tedi" });
	expect((await ask("stop")).stops?.failed.length).toBe(failure ? 1 : 0);
	// Asking after the job is no stop, even while the stop is unconfirmed.
	expect((await ask("status")).stops).toBeUndefined();
});

test("a failed run keeps the job followed, so a stop reaches the retry", async () => {
	const { said, sent, run, told, failing } = await followed({
		at: "cancel",
		error: denied,
	});
	// A refused stop first: the job is still followed afterwards.
	await said("Stop Tedi");
	failing.now = undefined;
	await run(ended("one", "failed", "Crashed."));
	// The refusal still stands between the runs, and nothing is announced.
	expect(await said("What is Tedi doing?")).toBe(
		`Tedi may not have been stopped: delayed\n${DENIED}`,
	);
	expect(told).toEqual([]);
	await run(live("two"));
	expect(await said("What is Tedi doing?")).toBe(
		"Tedi is working on it: delayed",
	);
	expect(await said("Stop Tedi")).toBe("Stopping Tedi.");
	expect(sent()).toEqual(["cancel:delayed", "stopAttempt:delayed"]);
	await run(ended("two", "cancelled", "Stopped."));
	expect(told).toEqual(["stopped:delayed"]);
});

test("a stop between a failed run and its retry takes the task back", async () => {
	const { said, sent, run, told, dispositions } = await followed();
	await run(ended("one", "failed", "Crashed."));
	const between = "Tedi had a failed run: delayed\nTedix may try again.";
	expect(await said("What is Tedi doing?")).toBe(between);
	expect(inGerman(between)).toBe(
		"Tedi hatte einen fehlgeschlagenen Lauf: delayed\nTedix versucht es vielleicht noch einmal.",
	);
	expect(told).toEqual([]);
	expect(await said("Stop the job")).toBe("Stopping Tedi.");
	expect(sent()).toEqual(["cancel:delayed"]);
	expect(dispositions.get("delayed")).toBe("cancelled");
	expect(told).toEqual(["stopped:delayed"]);
});

test("the last failure is told once, and the open task can still be stopped", async () => {
	const { said, sent, run, told, limited } = await followed();
	await run(ended("one", "failed", "Crashed."));
	limited.add("delayed");
	await Bun.sleep(40);
	const failed = "Tedi could not finish: delayed\nCrashed.";
	expect(await said("What is Tedi doing?")).toBe(failed);
	// A limit that cannot be read for a moment changes nothing.
	limited.clear();
	await Bun.sleep(80);
	limited.add("delayed");
	await Bun.sleep(80);
	expect(await said("What is Tedi doing?")).toBe(failed);
	expect(told).toEqual(["failed:delayed"]);
	expect(await said("Stop Tedi")).toBe("Stopping Tedi.");
	expect(sent()).toEqual(["cancel:delayed"]);
	expect(await said("Stop Tedi")).toBe("Tedi has no job to stop.");
});

test.each(
	["running", "paused"].flatMap((runtimeState) => [
		{ runtimeState, first: "Stopping Tedi.", writes: 1, failure: undefined },
		{
			runtimeState,
			first: `Tedi may not have been stopped: delayed\n${UNSURE}`,
			writes: 3,
			failure: { at: "stopAttempt", error: lost, afterWrite: true },
		},
	]),
)(
	"a repeated stop of a $runtimeState run says it is not confirmed, after: $first",
	async ({ runtimeState, failure, first, writes }) => {
		const { said, sent, run, told, failing, stops, dispositions } =
			await followed(failure);
		await run(live("one", runtimeState));
		expect(await said("Stop Tedi")).toBe(first);
		expect([...stops]).toEqual(["one"]);
		// Tedix takes one stop for each run, so a second one is refused.
		failing.now = undefined;
		const pending =
			"Tedi was asked to stop: delayed\nTedix has not confirmed that yet.";
		expect(await said("Stop Tedi")).toBe(pending);
		expect(await said("Stop the job")).toBe(pending);
		expect(await said("What is Tedi doing?")).toBe(pending);
		expect(inGerman(pending)).toBe(
			"Tedi wurde zum Anhalten aufgefordert: delayed\nTedix hat das noch nicht bestätigt.",
		);
		// A refused second stop asks whether the task can be taken back instead.
		expect(sent()).toEqual(
			["stopAttempt", "stopAttempt", "cancel"]
				.slice(0, writes)
				.map((action) => `${action}:delayed`),
		);
		expect(dispositions.get("delayed")).toBe("accepted");
		expect(told).toEqual([]);
		// Only the run's settlement says it was stopped.
		await run(ended("one", "cancelled", "Stopped."));
		expect(told).toEqual(["stopped:delayed"]);
		expect(await said("Stop Tedi")).toBe("Tedi has no job to stop.");
		// The next job is handed over and stopped as any other.
		await said(ask("Tedi", "next"));
		expect(await said("Stop Tedi")).toBe("Stopping Tedi.");
		expect(sent().at(-1)).toBe("cancel:next");
	},
);

test("a paused run is reported as paused until it goes on", async () => {
	const { handoff, said, sent, run } = await followed();
	await run(live("one", "paused"));
	const paused = "Tedi is paused: delayed";
	expect(await said("What is Tedi doing?")).toBe(paused);
	expect(inGerman(paused)).toBe("Tedi ist pausiert: delayed");
	expect(handoffNews(handoff.jobs()[0]!).text).toBe(paused);
	await run(live("one"));
	expect(await said("What is Tedi doing?")).toBe(
		"Tedi is working on it: delayed",
	);
	expect(sent()).toEqual([]);
});

test("a held job whose stopped run expired is not said to be unstarted", async () => {
	let dispatchState = "ready";
	globalThis.fetch = (async (url: string) => {
		const path = String(url).split("/rpc/")[1]!;
		return Response.json({
			json:
				path === "workItems/listAttempts"
					? {
							data: [
								{ id: "one", runtimeState: "expired", outcome: "expired" },
							],
						}
					: path === "workItems/getById"
						? { workItem: { disposition: "accepted", dispatchState } }
						: { id: "job-1", version: 1 },
		});
	}) as unknown as typeof fetch;
	const handoff = macHandoff(
		(request) => folderPlace(folder, request, () => {}),
		() => {},
		onThisMac,
		60_000,
	);
	await handoff.start(ask("Tedi", "delayed"));
	const status = async () =>
		(await answerHandoff(handoff, { do: "status" })).text;
	dispatchState = "held";
	const held =
		"Tedi is on hold: delayed\nIts run ended without finishing. Open it to start it again.";
	expect(await status()).toBe(held);
	expect(inGerman(held)).toBe(
		"Tedi ist zurückgestellt: delayed\nSein Lauf ist geendet, ohne fertig zu werden. Öffne ihn, um ihn neu zu starten.",
	);
	// Released again: it is back in line.
	dispatchState = "ready";
	expect(await status()).toBe("Tedi has not started yet: delayed");
});

test("an accepted stop does not reach or colour a newer run", async () => {
	const { said, sent, run, stops } = await followed();
	await run(live("one", "paused"));
	expect(await said("Stop Tedi")).toBe("Stopping Tedi.");
	// The hold lapses unsettled, and someone lets the task run again.
	await run({ id: "one", runtimeState: "expired", outcome: "expired" });
	await run(live("two"));
	expect(await said("What is Tedi doing?")).toBe(
		"Tedi is working on it: delayed",
	);
	expect(await said("Stop Tedi")).toBe("Stopping Tedi.");
	expect([...stops]).toEqual(["one", "two"]);
	expect(sent()).toEqual(["stopAttempt:delayed", "stopAttempt:delayed"]);
});

test.each(["running", "paused"])(
	"a stop takes the task back from a %s run whose hold lapsed",
	async (runtimeState) => {
		const { said, sent, run, lapsed, dispositions } = await followed();
		lapsed.add("delayed");
		await run(live("one", runtimeState, { expiresAt: "2020-01-01T00:00:00Z" }));
		expect(await said("Stop Tedi")).toBe("Stopping Tedi.");
		expect(sent()).toEqual(["cancel:delayed"]);
		expect(dispositions.get("delayed")).toBe("cancelled");
	},
);

/** A lease end as this Mac reads it, `seconds` from its own now. */
const leaseEnds = (seconds: number, runtimeState = "running") =>
	live("one", runtimeState, {
		expiresAt: new Date(Date.now() + seconds * 1000).toISOString(),
	});

test.each(
	["running", "paused"].flatMap((runtimeState) => [
		{
			runtimeState,
			clock: "ahead of a live lease",
			seconds: -300,
			gone: false,
			writes: ["cancel", "stopAttempt"],
			disposition: "accepted",
		},
		{
			runtimeState,
			clock: "behind a lapsed lease",
			seconds: 120,
			gone: true,
			writes: ["stopAttempt", "cancel"],
			disposition: "cancelled",
		},
	]),
)(
	"the server decides how a $runtimeState run stops when this Mac is $clock",
	async ({ runtimeState, seconds, gone, writes, disposition }) => {
		const { said, sent, run, lapsed, stops, dispositions } = await followed();
		if (gone) lapsed.add("delayed");
		await run(leaseEnds(seconds, runtimeState));
		expect(await said("Stop Tedi")).toBe("Stopping Tedi.");
		expect(sent()).toEqual(writes.map((action) => `${action}:delayed`));
		expect(dispositions.get("delayed")).toBe(disposition);
		// A stop Tedix has taken is not sent again.
		if (!gone) {
			expect(await said("Stop Tedi")).toContain("was asked to stop");
			expect([...stops]).toEqual(["one"]);
			expect(sent().filter((call) => call.startsWith("stop"))).toHaveLength(1);
		}
	},
);

test.each([
	["denied cancel", -300, "cancel", denied, DENIED, "running"],
	["lost cancel", -300, "cancel", lost, UNSURE, "running"],
	["denied stop", 120, "stopAttempt", denied, DENIED, "running"],
	["lost stop", 120, "stopAttempt", lost, UNSURE, "running"],
	["denied stop of a paused run", 120, "stopAttempt", denied, DENIED, "paused"],
] as const)(
	"a %s is not followed by the other operation",
	async (_, seconds, at, error, why, runtimeState) => {
		const { said, sent, run, failing } = await followed();
		await run(leaseEnds(seconds, runtimeState));
		failing.now = { at, error };
		expect(await said("Stop Tedi")).toBe(
			`Tedi may not have been stopped: delayed\n${why}`,
		);
		expect(sent()).toEqual([`${at}:delayed`]);
	},
);

test.each([
	[-300, "cancel", "running"],
	[120, "stopAttempt", "running"],
	[120, "stopAttempt", "paused"],
] as const)(
	"nothing follows a refused %d s %s once another account is here",
	async (seconds, at, runtimeState) => {
		const { say, sent, run, failing, switchTo } = await followed();
		await run(leaseEnds(seconds, runtimeState));
		failing.now = {
			at,
			get error() {
				switchTo({ account: "bob@example.com", organization: "acme" });
				return new OsCallError("CONFLICT", "Refused.");
			},
		};
		await say("Stop Tedi");
		expect(sent()).toEqual([`${at}:delayed`]);
	},
);

test("a run that ended while its stop was refused is not cancelled", async () => {
	const { said, sent, run, runs, lapsed } = await followed();
	lapsed.add("delayed");
	await run(leaseEnds(120));
	const stop = said("Stop Tedi");
	runs.set("delayed", ended("one", "succeeded", "Title fixed."));
	expect(await stop).toBe("Tedi is done: delayed\nTitle fixed.");
	expect(sent()).toEqual(["stopAttempt:delayed"]);
});

const NEWER =
	"Tedi may not have been stopped: delayed\nThere is now a newer run of this job. To stop it, say your stop command again.";

/** As the API words a refused cancellation. */
const ACTIVE_RUN =
	"NOT_READY: Work is accepted with active Attempt 0d9f1c3e-5b7a-4c2e-9f10-2a6b8c4d1e77; it cannot be cancelled until that Attempt settles";

test.each([
	["the newer run was read", false, NEWER],
	[
		"the read failed",
		true,
		"Tedi may not have been stopped: delayed\nTedix did not do that: The request was refused.",
	],
])(
	"a refused cancellation hides internals when %s",
	async (_, unread, english) => {
		const { said, run, runs, stops, beforeWrite, wording } = await followed();
		await run(leaseEnds(-300));
		wording.now = ACTIVE_RUN;
		beforeWrite.now = () => {
			runs.set("delayed", { ...leaseEnds(-300), id: "two" });
			if (!unread) return;
			// The server's own look succeeds; the Mac's read after it does not.
			let looks = 0;
			runs.get = (id) => {
				if (++looks === 1) return Map.prototype.get.call(runs, id);
				delete (runs as { get?: unknown }).get;
				throw Error("offline");
			};
		};
		const answer = await said("Stop Tedi");
		expect(answer).toBe(english);
		expect(inGerman(answer)).toBe(
			unread
				? "Tedi wurde möglicherweise nicht angehalten: delayed\nTedix hat das nicht getan: Die Anfrage wurde abgelehnt."
				: "Tedi wurde möglicherweise nicht angehalten: delayed\nInzwischen gibt es einen neuen Lauf dieses Auftrags. Um ihn anzuhalten, sag deinen Stopp-Befehl noch einmal.",
		);
		expect([...stops]).toEqual([]);
		// The fresh stop is for the new run.
		expect(await said("Stop Tedi")).toBe("Stopping Tedi.");
		expect([...stops]).toEqual(["two"]);
	},
);

test.each(["running", "paused"])(
	"a run that starts before the stop of a %s one arrives is left alone until asked again",
	async (runtimeState) => {
		const { said, sent, run, runs, stops, beforeWrite } = await followed();
		await run(live("one", runtimeState));
		beforeWrite.now = () => runs.set("delayed", live("two"));
		expect(await said("Stop Tedi")).toBe(NEWER);
		// Neither the new run nor the whole task was touched.
		expect([...stops]).toEqual([]);
		expect(sent()).toEqual(["stopAttempt:delayed"]);
		expect(await said("Stop Tedi")).toBe("Stopping Tedi.");
		expect([...stops]).toEqual(["two"]);
		expect(sent()).toEqual(["stopAttempt:delayed", "stopAttempt:delayed"]);
	},
);

test.each([
	["running", leaseEnds(-300)],
	["paused", leaseEnds(-300, "paused")],
	["failed", ended("one", "failed", "Crashed.")],
])(
	"a refused cancellation decided on a %s run leaves a newer one alone",
	async (_, first) => {
		const { said, sent, run, runs, stops, beforeWrite, dispositions, wording } =
			await followed();
		await run(first);
		wording.now = ACTIVE_RUN;
		// The watch has read the new run too before the refusal arrives.
		beforeWrite.now = () => run({ ...leaseEnds(-300), id: "two" });
		expect(await said("Stop Tedi")).toBe(NEWER);
		expect(sent()).toEqual(["cancel:delayed"]);
		expect([...stops]).toEqual([]);
		expect(dispositions.get("delayed")).toBe("accepted");
		expect(runs.get("delayed")).toMatchObject({ id: "two" });
		// Asked again, the stop is for the new run.
		expect(await said("Stop Tedi")).toBe("Stopping Tedi.");
		expect([...stops]).toEqual(["two"]);
	},
);

test("a stop asked before any run reaches the first one that starts", async () => {
	const { said, sent, runs, stops, beforeWrite } = await followed();
	beforeWrite.now = () => runs.set("delayed", live("one"));
	expect(await said("Stop Tedi")).toBe("Stopping Tedi.");
	expect(sent()).toEqual(["cancel:delayed", "stopAttempt:delayed"]);
	expect([...stops]).toEqual(["one"]);
});

test("nothing is sent, told or left unhandled for another account", async () => {
	const unhandled: unknown[] = [];
	const catchIt = (error: unknown) => unhandled.push(error);
	process.on("unhandledRejection", catchIt);
	const race = await followed({ at: "cancel", error: lost });
	await race.said("Stop Tedi");
	race.switchTo({ account: "bob@example.com", organization: "acme" });
	await race.run(ended("one", "failed", "Secret."));
	expect(await race.said("Stop Tedi")).toBe("Tedi has no job to stop.");
	expect(race.sent()).toEqual(["cancel:delayed"]);
	expect(race.told).toEqual([]);
	process.off("unhandledRejection", catchIt);
	expect(unhandled).toEqual([]);
});

test("a named stop reports every job it did not stop", async () => {
	const { say, calls, entered, release } = handoffRace("create", {
		at: "create",
		error: new OsCallError("FORBIDDEN", "No."),
	});
	await say(ask("Tedi", "one"));
	const start = say(ask("Tedi", "delayed"));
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
		joinAnswers([
			`Tedi may not have been stopped: new\n${unsure}`,
			"Tedi may not have been stopped: old\nTedix did not do that: No.",
		]),
	);
	expect(inGerman(text)).toBe(
		"Tedi wurde möglicherweise nicht angehalten: new\nSieh auf der Work-Seite nach, bevor du noch einmal fragst.\nTedi wurde möglicherweise nicht angehalten: old\nTedix hat das nicht getan: No.",
	);
	expect(handoff.jobs().map(({ state }) => state)).toEqual([
		"stop_unconfirmed",
		"stop_unconfirmed",
	]);
});

test("each job in a combined stop answer is German, agent words as written", async () => {
	// Reads like product text, and holds the invisible job mark itself.
	const said =
		"Title fixed.\n\u2063Tedi may not have been stopped: old\nTedix did not do that: No.\nSharing stopped.";
	const done = `Bob has the job: x is done: y`;
	const refused =
		"Tedi may not have been stopped: old\nTedix did not do that: No.";
	const german =
		"Tedi wurde möglicherweise nicht angehalten: old\nTedix hat das nicht getan: No.";
	const lost = "lost";
	for (const order of [
		["old", done, lost, "broken"],
		["broken", lost, done, "old"],
	]) {
		let stopping = false;
		const calls: string[] = [];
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
						const id = (input.id ?? input.title)!;
						if (path === "workItems/listAttempts") {
							// Both end only once the stop looks at them.
							const outcome = { [done]: "succeeded", broken: "failed" }[id];
							const run = stopping && outcome;
							return {
								data: run
									? [{ runtimeState: "finished", outcome, summary: said }]
									: [],
							} as T;
						}
						if (path === "workItems/getById") return { workItem: {} } as T;
						calls.push(`${path.replace("workItems/", "")}:${id}`);
						if (path === "workItems/cancel")
							throw id === lost
								? new TypeError("Connection lost")
								: new OsCallError("FORBIDDEN", "No.");
						return { id, version: 1 } as T;
					},
				};
			},
			() => {},
			onThisMac,
			60_000,
		);
		for (const job of order) await handoff.start(ask("Tedi", job));
		stopping = true;
		calls.length = 0;
		const { text } = await answerHandoff(handoff, { do: "stop", who: "Tedi" });
		const answers: Record<string, [string, string]> = {
			old: [refused, german],
			[done]: [
				`Tedi is done: ${done}\n${said}`,
				`Tedi ist fertig: ${done}\n${said}`,
			],
			[lost]: [
				`Tedi may not have been stopped: lost\nLook on the Work page before you ask again.`,
				"Tedi wurde möglicherweise nicht angehalten: lost\nSieh auf der Work-Seite nach, bevor du noch einmal fragst.",
			],
			// A failed run leaves the task open, so a stop takes it back too.
			broken: [
				"Tedi may not have been stopped: broken\nTedix did not do that: No.",
				"Tedi wurde möglicherweise nicht angehalten: broken\nTedix hat das nicht getan: No.",
			],
		};
		const newest = order.toReversed().map((job) => answers[job]!);
		expect(text).toBe(joinAnswers(newest.map(([english]) => english)));
		expect(inGerman(text)).toBe(newest.map(([, de]) => de).join("\n"));
		// One cancellation for each job still open, none for an ended one.
		expect(calls.sort()).toEqual([
			"cancel:broken",
			"cancel:lost",
			"cancel:old",
		]);
	}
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

test("a polite or trailing form of a job control is still one", () => {
	const said = (text: string) => handoffRequest(text, ["Claude Code", "Codex"]);
	for (const [text, request] of [
		["Stop Codex, please.", "stop"],
		["Stop Codex please, Tedix", "stop"],
		["Could you stop Codex?", "stop"],
		["Would you, please, stop Claude Code? Thanks.", "stop"],
		["Can you please cancel the job?", "stop"],
		["Okay, so stop Codex", "stop"],
		["Stopp Codex, bitte.", "stop"],
		["Also, stoppe Codex bitte", "stop"],
		["Kannst du Codex stoppen?", "stop"],
		["Könntest du bitte den Auftrag abbrechen?", "stop"],
		["Würden Sie Claude anhalten?", "stop"],
		["What is Codex doing, please?", "status"],
		["So, how is Codex getting on?", "status"],
		["Okay, so how is Codex getting on?", "status"],
		["Is Codex done yet, please?", "status"],
		["Was macht Codex, bitte?", "status"],
		["Wie weit ist Codex, bitte?", "status"],
	])
		expect([text, said(text!)?.do]).toEqual([text, request]);
	// A question does not say to stop it: which is meant is asked.
	for (const text of [
		"Stop Codex?",
		"Did you stop Codex?",
		"Should you stop Codex, please?",
	])
		expect([text, said(text)?.do]).toEqual([text, "which"]);
	for (const other of [
		"Don't stop Codex, please",
		"Could you not stop Codex?",
		"Kannst du Codex nicht stoppen?",
		"Stopp Codex nicht, bitte",
		'"Stop Codex, please"',
		'Write "stop Codex, please"',
		"Could you stop Codex from pushing?",
		"So, ask Codex to fix it",
		"Could you ask Codex to fix it?",
	])
		expect([other, said(other)]).toEqual([other, undefined]);
	// The infinitive is a German order too, as "Den Job anhalten" is.
	expect(said("Codex anhalten, bitte")).toEqual({
		do: "stop",
		who: "Codex",
	});
	// A job keeps its words.
	expect(said("Ask Codex to say “stop, please”, thanks.")).toMatchObject({
		do: "start",
		job: "say “stop, please”, thanks.",
	});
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

test("a politely said status and stop read and cancel the posted job", async () => {
	const { calls, say } = cloud({
		...posted,
		"osWorkspaces/work/listProjects": { items: [{ projectId: "p1" }] },
		"projects/list": { data: [{ id: "p1", name: "Website" }] },
	});
	const writes = () =>
		calls
			.map(({ path }) => path)
			.filter((path) => /\/(?:create|accept|cancel|stopAttempt)$/.test(path));
	await say("Ask Tedi to fix the title");
	expect((await say("So, what is Tedi doing, please?")).text).toBe(
		"Tedi has not started yet: fix the title",
	);
	expect(writes()).toEqual(["workItems/create", "workItems/accept"]);
	expect((await say("Could you stop Tedi, please?")).text).toBe(
		"Stopping Tedi.",
	);
	expect(writes()).toEqual([
		"workItems/create",
		"workItems/accept",
		"workItems/cancel",
	]);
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
	expect((await none.say("Ask Codex to fix the title")).text).toStartWith(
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
	expect((await ready.say("Ask Codex to fix the title")).text).toBe(
		"Posted. An owner or admin has to accept it before it starts: fix the title\nIn workspace Team.",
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

test("cut and shown job answers keep the jobs' words and no job mark", () => {
	const run = "\u2063".repeat(300);
	const news = [
		`Tedi is done: ${run}\n${"a".repeat(200)}`,
		`Codex is done: ${"b".repeat(900)}`,
	];
	const english = news.join("\n");
	const joined = joinAnswers(news);
	expect(unmarked(joined)).toBe(english);
	for (const limit of [400, 450, 1000]) {
		const cut = shorten(joined, limit);
		expect(unmarked(cut)).toBe(english.slice(0, limit));
		expect(inGerman(cut).startsWith("Tedi ist fertig: ")).toBe(true);
		expect(inGerman(cut).includes("\u2063".repeat(301))).toBe(false);
		if (limit > news[0]!.length + 20)
			expect(inGerman(cut)).toContain("\nCodex ist fertig: b");
	}
	// Text that only looks joined is someone's own.
	for (const own of ["\u2063a", "a\n\u2063b", run])
		expect([unmarked(own), inGerman(own)]).toEqual([own, own]);
});

test("a place name reading like other news stays whole in German", async () => {
	for (const name of [
		"Notes Sharing stopped.",
		"What macOS changed today. Notes",
	])
		for (const [message, german] of [
			["Tedi has the job: fix it", "Tedi hat den Auftrag: fix it"],
			[
				"Posted, but not started. Open it to start it: fix it",
				"Erstellt, aber nicht gestartet. Öffne es, um es zu starten: fix it",
			],
		])
			expect(inGerman(`${message}\nIn folder ${name}.`)).toBe(
				`${german}\nIn: Ordner ${name}.`,
			);
	expect(inGerman("Live voice disconnected. Sharing stopped.")).toBe(
		"Live-Sprache wurde getrennt. Freigabe beendet.",
	);
	expect(inGerman("macOS changed a to b.")).toBe("macOS hat a zu b geändert.");
});

test("the same verbs stop a named job, and only when that is all they say", () => {
	const said = (text: string) =>
		handoffRequest(text, ["Tedi", "Claude Code", "Codex"]);
	for (const [text, who] of [
		["Abort Codex", "Codex"],
		["Could you call Codex off?", "Codex"],
		["Tedi, abort Claude Code", "Claude Code"],
		["Abort Tedi", "Tedi"],
		["Brich Codex ab", "Codex"],
		["Abort the job", undefined],
		["Tedi, call off the job", undefined],
		["Brich den Auftrag ab", undefined],
		["Halte den Job bitte an", undefined],
	])
		expect([text, said(text!)]).toEqual([
			text,
			{ do: "stop", ...(who && { who }) },
		]);
	// Letting go of a job does not say to stop it.
	expect(said("Forget Codex")).toEqual({ do: "nothing", who: "Codex" });
	expect(said("Never mind the job")).toEqual({ do: "nothing" });
	// A question does not say to stop it: which is meant is asked.
	expect(said("Abort Codex?")).toEqual({ do: "which", who: "Codex" });
	for (const other of [
		"Don't abort Codex",
		"Brich den Auftrag nicht ab",
		'"Abort Codex"',
		"Abort the job application form",
		"Abort Codex from the menu",
		"Quit Codex",
		// Said to Control Mac, about its own task.
		"Cancel the task",
		"Tedi, abort",
	])
		expect([other, said(other)]).toEqual([other, undefined]);
});

test("words that name nothing to work on are not posted as a job", () => {
	const said = (text: string) =>
		handoffRequest(text, ["Tedi", "Claude Code", "Codex"])?.do;
	for (const text of [
		"Codex, scratch that",
		"Scratch that, Codex",
		"Tell Codex to hold off",
		"Codex, we don't need it anymore",
		"Codex, I changed my mind",
		"Codex, stop it and leave it",
		"Codex, brich die Aufgabe ab",
		"Codex, hat sich erledigt",
		"Codex, ich habe es mir anders überlegt",
		// The same shape, so these need the thing to work on too.
		"Codex, fix it",
		"Codex, continue",
	])
		expect([text, said(text)]).toEqual([text, "nothing"]);
	for (const text of [
		"Codex, make a plan",
		"Codex, update dependencies",
		"Codex, commit and push",
		"Codex, the title is wrong. Fix it",
		"Codex, we need a dark mode",
		"Codex, I changed my mind, use the old header",
		"Codex, explain the cancel logic",
		"Codex, abort, then retry the upload",
		"Codex, never cancel it",
		"Codex, hör nicht auf",
		"Codex, mach eine Liste der Fehler",
		"Codex, Tests reparieren",
	])
		expect([text, said(text)]).toEqual([text, "start"]);
	// May be about the app.
	expect(said("Get Codex running")).toBeUndefined();
});

test("asking which was meant looks up and stops no job", async () => {
	const touched: string[] = [];
	const handoff = {
		owner: () => ({ account: "", organization: "" }),
		jobs: () => (touched.push("jobs"), []),
		start: () => (touched.push("start"), Promise.reject(new Error())),
		stop: () => (touched.push("stop"), Promise.reject(new Error())),
		check: () => (touched.push("check"), Promise.reject(new Error())),
	};
	for (const said of ["Kill Codex", "Was treibt Codex?", "Kill the job"]) {
		const request = handoffRequest(said, ["Codex"])!;
		expect(request.do).toBe("which");
		const { text, stops } = await answerHandoff(handoff, request);
		expect(text).toStartWith("Do you mean the job");
		expect(stops).toBeUndefined();
		expect(inGerman(text)).toStartWith("Meinst du den Auftrag");
	}
	expect(touched).toEqual([]);
	// The screen, an object, a negation, a quote or a question of what it is.
	for (const other of [
		"Open Codex",
		"Quit Codex",
		"Click on the Codex tab",
		"Scroll down in Codex",
		"Stop the Codex download",
		"Don't kill Codex",
		'Type "kill Codex"',
		"Type kill Codex",
		"What is Codex?",
		"Kill the process",
	])
		expect([other, handoffRequest(other, ["Codex"])]).toEqual([
			other,
			undefined,
		]);
});

test("an ordinary noun is not a job target even when it shares an active agent's name", () => {
	const jobs = () => [{ who: "Cursor" }];
	for (const text of [
		"Hide the cursor",
		"How do I hide the cursor?",
		"Wie bewege ich den Cursor?",
	])
		expect([text, handoffRequest(text, ["Cursor"], jobs)]).toEqual([
			text,
			undefined,
		]);
	expect(handoffRequest("Kill Cursor", ["Cursor"], jobs)).toEqual({
		do: "which",
		who: "Cursor",
	});
});

test("calling something off after a name posts and stops nothing", async () => {
	const agents = ["Tedi", "Claude Code", "Codex"];
	const touched: string[] = [];
	const handoff = {
		owner: () => ({ account: "", organization: "" }),
		jobs: () => (touched.push("jobs"), []),
		start: () => (touched.push("start"), Promise.reject(new Error())),
		stop: () => (touched.push("stop"), Promise.reject(new Error())),
		check: () => (touched.push("check"), Promise.reject(new Error())),
	};
	for (const said of [
		"Codex, never mind",
		"Claude, that’s enough for now.",
		"Okay, Claude, that's enough",
		"Ok Codex: never mind",
		"Okay, let Claude know",
		"Codex. Never mind.",
		"Codex stop",
		"Codex, no, forget it, thanks",
		"Ask Codex to cancel",
		"Sag Codex, vergiss es",
		"Never mind, Codex",
		"Ask Tedi to never mind",
		"Codex, abort",
		"Codex, stop the job",
		"Codex, call it off",
		"Codex, skip it",
		"Codex, vergiss das",
		"Codex abort.",
		"Abort, Codex",
		"Hey Tedix, Codex, please call that off",
		"Tell Codex to scrap that",
		"Hand this to Codex: cancel the job",
		"Codex, could you stop?",
		"Codex, no need",
		"Codex, you can stop now",
		"Codex, just drop everything",
		"Codex, brich den Auftrag ab",
		"Codex, doch nicht",
		"Sag Codex, er soll den Job abbrechen",
		"Lass Codex das vergessen",
	]) {
		const request = handoffRequest(said, agents)!;
		expect([said, request?.do]).toEqual([said, "nothing"]);
		const { text } = await answerHandoff(handoff, request);
		expect(text).toStartWith("I did not start a job for ");
		expect(inGerman(text)).toStartWith("Ich habe für ");
	}
	const unnamed = await answerHandoff(handoff, { do: "nothing" });
	expect(inGerman(unnamed.text)).toStartWith("Ich habe keinen Auftrag ");
	expect(touched).toEqual([]);
	for (const job of [
		"add a never mind button",
		'write "never mind" in the footer',
		"say “that's enough” at the end",
		"never mind the footer, fix the header",
		"stop the dev server",
		"leave it blank",
		"abort the migration",
		"skip the flaky test",
		"call it off-by-one in the comment",
		"skip it in CI and fix the build",
		'add an "abort" button',
		'"call it off"',
		"don't abort",
		"do not call it off",
		"never mind the job, fix the header",
		"vergiss das Semikolon nicht",
		"brich die Zeile ab",
	])
		expect(handoffRequest(`Codex, ${job}`, agents)).toMatchObject({
			do: "start",
			job,
		});
	expect(
		handoffRequest("Codex and Claude, never mind", agents),
	).toBeUndefined();
	// "Tedi" is also Control Mac's own name: a call-off said to it is for what
	// Control Mac is doing. Stopping the agent's job keeps its own words.
	for (const own of [
		"Tedi, never mind",
		"Tedi stop",
		"Never mind, Tedi.",
		"Stop, Tedi",
		"Tedi, stop watching",
	])
		expect([own, handoffRequest(own, agents)]).toEqual([own, undefined]);
	expect(handoffRequest("Stop Tedi", agents)?.do).toBe("stop");
	expect(handoffRequest("Tedi soll den Titel ändern", agents)?.do).toBe(
		"start",
	);
});

test("commas can mark the edges of a job cancellation's object", () => {
	const parse = (text: string) =>
		handoffRequest(text, ["Codex", "Claude Code"]);
	for (const [text, who] of [
		["Stopp was Codex gerade macht", "Codex"],
		["Stopp, was Codex gerade macht", "Codex"],
		["Brich ab, was Claude Code macht.", "Claude Code"],
		["Was Codex gerade macht, abbrechen!", "Codex"],
		["Stop what Codex is doing", "Codex"],
		// Any joining mark, another verb of doing, a pointer before the clause.
		["Stopp: was Codex, da, gerade tut", "Codex"],
		["Hör auf mit dem, was Claude Code grade macht", "Claude Code"],
		["Kannst du das abbrechen, was Codex macht?", "Codex"],
		["Could you cancel, whatever Claude Code is doing?", "Claude Code"],
	] as const)
		expect([text, parse(text)]).toEqual([text, { do: "stop", who }]);

	for (const text of [
		"Nein, stopp nicht, was Codex gerade macht.",
		"Don't cancel, what Codex is doing.",
		'Write "Stopp, was Codex gerade macht".',
		"Stop, edit what Codex is doing.",
	])
		expect([text, parse(text)]).toEqual([text, undefined]);
	// Its own sentence, an unknown verb or more words: ask which was meant.
	for (const text of [
		"Stop. What Codex is doing.",
		"Halt – was Codex so treibt",
		"Stop what Codex is doing, not the task",
	])
		expect([text, parse(text)]).toEqual([text, { do: "which", who: "Codex" }]);
});

test("a command whose object is an agent's job asks which is meant", () => {
	const parse = (text: string) =>
		handoffRequest(text, ["Codex", "Claude Code"], () => [{ who: "Codex" }]);
	// The command word is open: one Control Mac does not know still asks.
	for (const text of [
		"Please terminate the Codex job now.",
		"I'd like you to cancel all the Codex jobs for me",
		"Brich alle Codex Aufträge für mich ab",
		"Can you wipe out that Codex run?",
		"Shut Codex's job down",
		"Quit the Codex job",
		"Cancel the job Codex has",
		"Kill the job you gave Codex",
		"Kill the job that Codex is running",
		"Brich den Auftrag, den du Codex gegeben hast, ab",
		"Würg den Auftrag von Codex ab",
		"Kannst du den Codex-Auftrag bitte abbrechen?",
	])
		expect([text, parse(text)]).toEqual([text, { do: "which", who: "Codex" }]);
	for (const other of [
		"Terminate the Claude job",
		'Type "cancel the Codex job"',
		"Scroll to the Codex job",
		"Show the Codex job",
		"Click the Codex job",
		"Cancel the Codex print job",
		"Copy the job title into Codex",
		"Cancel the job for the Codex application",
		"Stop the download in the Codex job",
	])
		expect([other, parse(other)]).toEqual([other, undefined]);
});

test("a negated command on an agent's job asks for nothing", () => {
	const parse = (text: string) =>
		handoffRequest(text, ["Codex", "Claude Code"], () => [{ who: "Codex" }]);
	for (const text of [
		"Don't cancel the Codex job",
		"Den Codex Auftrag nicht abbrechen",
		"Never terminate Codex's job",
		"Please do not ever wipe out the job you gave Codex",
		"You shouldn't shut that Codex run down",
		"I don't want you to kill the Codex job",
		"Can you not quit the Codex job?",
		"Nicht den Codex-Auftrag abbrechen!",
		"Brich den Codex Auftrag nicht ab",
		"Brich ja nicht den Auftrag von Codex ab",
		"Du sollst den Auftrag, den du Codex gegeben hast, niemals beenden.",
		"Würg den Codex-Auftrag bloß nicht ab",
		"Kannst du den Codex-Auftrag bitte nicht abbrechen?",
		"Don't cancel either of the Codex jobs",
		"Please do not terminate either of the remaining Codex runs",
		"You mustn’t abort any of the running Codex tasks",
		"Call neither of the jobs for Codex off",
		"Terminate no Codex runs",
		"Bitte brich keine Codex-Aufträge ab",
		"Bitte brich keinen der Codex-Aufträge ab",
		"Brich keinen von den laufenden Aufträgen von Codex ab",
		"Keinen der laufenden Aufträge von Codex bitte beenden.",
	])
		expect([text, parse(text)]).toEqual([text, { do: "nothing" }]);
	for (const other of [
		"Don't terminate the Claude job",
		"Cancel none of the Claude jobs",
		'Type "don\'t cancel the Codex job"',
		"Schreib „keine Codex-Aufträge abbrechen“",
		'"Never cancel the Codex job"',
		"Don't click the Codex job",
		"Don't close either of the Codex job windows",
		"Close none of the Codex job windows",
		"Brich keine Codex-Druckaufträge ab",
		"Don't scroll to the Codex job",
		"Do not show the Codex job",
		"Nicht den Codex Auftrag anzeigen",
		"Don't forget to cancel the Codex job",
		"Don't cancel the Codex print job",
		"Don't stop the download in the Codex job",
		"Don't cancel the dialog in Codex",
	])
		expect([other, parse(other)]).toEqual([other, undefined]);
});

test("negative job selections and continuation describe jobs to leave alone", () => {
	const jobs = () => [{ who: "Codex" }, { who: "Codex" }];
	const parse = (text: string) =>
		handoffRequest(text, ["Codex", "Claude Code"], jobs);
	for (const text of [
		"Bitte stoppe keinen meiner Codex-Aufträge",
		"Beende bitte weder den ersten noch den zweiten Codex-Auftrag",
		"Leave both Codex jobs running",
		"Stop neither the first nor the third Codex task",
		"Stopp bitte keine unserer Codex-Aufgaben",
		"Let Codex jobs run",
		"Keep all the jobs for Codex going",
		"Du sollst beide Codex-Aufträge weiterlaufen lassen.",
		"Cancel neither the older nor the newer Codex job",
		"Call neither the earliest nor the latest task for Codex off tonight",
		"Bitte weder den älteren noch den jüngeren Codex-Auftrag beenden vor morgen",
		"Brich weder den früheren, noch den späteren Auftrag von Codex ab",
		"Keep both Codex jobs running in the background",
		"Let the earlier Codex run finish before lunch",
		"Leave the later job for Codex going indefinitely",
		"Keep the older and the newer Codex task quietly running overnight",
		"Lass den älteren Codex-Auftrag im Hintergrund weiterlaufen bis morgen",
		"Den jüngeren Codex-Auftrag ruhig weiterlaufen lassen, solange ich weg bin",
	])
		expect([text, parse(text)]).toEqual([text, { do: "nothing" }]);
	for (const text of [
		"Pause the newer Codex job for now",
		"Cancel either the earlier or the later Codex task",
		"Cancel the older and the newer Codex job",
		"Pausiere den jüngeren Codex-Auftrag bis morgen",
	])
		expect([text, parse(text)]).toEqual([text, { do: "which", who: "Codex" }]);
	for (const text of [
		'Type "Leave both Codex jobs running"',
		"Schreib „Beende weder den ersten noch den zweiten Codex-Auftrag“",
		"Leave both Codex job windows running",
		"Close neither the first nor the third Codex job window",
		"Close neither the older nor the newer Codex job window",
		"Keep the newest Codex job running status window open",
		"Scroll to the later Codex task",
		"Den jüngeren Codex-Auftrag ansehen",
		"Open the newer Codex job tab in the background",
		"Keep both Claude jobs running",
	])
		expect([text, parse(text)]).toEqual([text, undefined]);
	expect(parse("Let Codex fix the title")).toEqual({
		do: "start",
		who: "Codex",
		job: "fix the title",
	});
	expect(parse("Stop Codex")).toEqual({ do: "stop", who: "Codex" });
});

test("words around an ending and an agent's job keep it off the screen", () => {
	const parse = (text: string) =>
		handoffRequest(text, ["Codex"], () => [{ who: "Codex" }]);
	// Which one, manners, what follows, a second step and the verb put last.
	for (const text of [
		"Cancel every Codex job",
		"Cancel Codex's current task",
		"Would you mind killing the Codex coding job?",
		"I want the Codex job cancelled",
		"Cancel the Codex job before it finishes",
		"Open Mail and cancel the Codex job",
		"Cancel the Codex job, not the other one",
		"Cancel the Codex job, but close none of its windows",
		"The Codex job, cancel it",
		"Stop Codex from working on the job",
		"Why don't you cancel the Codex job?",
		"Call the second Codex job off, would you",
		"Brich bitte den zweiten Codex Auftrag ab",
		"Kannst du den Codex-Auftrag vielleicht abbrechen?",
	])
		expect([text, parse(text)]).toEqual([text, { do: "which", who: "Codex" }]);
	// The ending is of something else, or the words only tell, ask or quote.
	for (const other of [
		"Go to the end of the Codex job",
		"Drop the Codex job into the folder",
		"Stop the music when the Codex job is done",
		"Open the cancelled Codex job",
		"Has the Codex job stopped",
		"Remind me to stop the Codex job",
		"Click Stop on the Codex job",
		"Close the Codex job window",
		'Write "cancel every Codex job"',
	])
		expect([other, parse(other)]).toEqual([other, undefined]);
});
