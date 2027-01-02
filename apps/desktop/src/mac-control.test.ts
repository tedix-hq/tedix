import {
	noOrganizationOpen,
	turnResult,
	typingAdjustment,
} from "./mac-assist-result";
import { safeMacTurnTiming } from "./mac-turn-timing";
import { playKeyCycle } from "../scripts/play-key-cycle";
import { macCloud, type MacAccount, screenPlanError } from "./mac-cloud";
import { DENIALS, inGerman } from "./mac-german";
import { answerHandoff, type JobPlace, macHandoff } from "./mac-handoff";
import { OsCallError } from "./os-call";
import {
	type RuntimeEntitlementDenialCode,
	runtimeInferenceDenialReason,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import { openMacLive } from "./mac-live";
import {
	type Action,
	usesKeys,
	keyCycle,
	macInput,
	screenPlanner,
} from "./mac-control";
import { macTaskContext } from "./mac-task-context";
import { ScreenContextSchema } from "@tedix/api-contract/schemas/mac-control";
import {
	screenRequest,
	type ScreenContext,
	type ScreenDrawing,
} from "@tedix/api-contract/utils/mac-control";
import type { Session } from "electron";
import { expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { installedMacApps } from "./mac-installed-apps";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	OsStreamInterrupted,
	OsStreamTimeout,
	type OsStreamPhase,
} from "./os-call";
import {
	describeAction,
	requestedDestination,
	firstRequestedApp,
	returnKeyboard,
	canFollowWindow,
	heldKeys,
	wrongControl,
	overlaps,
	parseAction,
	repeatsInput,
	afterTyping,
	unsupportedStep,
	windowAction,
} from "./mac-control";

test("reject actions outside the display and text that could submit a form or disguise a launch", () => {
	const base = {
		action: "drag" as const,
		x: 0,
		y: 500,
		x2: 999,
		y2: 999,
		text: "",
	};
	expect(parseAction(base)).toEqual(base);
	const press = (text: string) =>
		parseAction({ ...base, action: "press", text });
	expect(press("ArrowDown")?.text).toBe("down");
	expect(press("shift+ArrowLeft")?.text).toBe("shift+left");
	expect(press("aewira")).toBeUndefined();
	expect(press("cmd+send")).toBeUndefined();
	expect(press("cmd+[")?.text).toBe("cmd+[");
	expect(parseAction({ ...base, x2: 1000 })).toBeUndefined();
	for (const text of ["Allow", "Don’t Allow", "Nicht erlauben"])
		expect(parseAction({ ...base, action: "click", text })).toBeUndefined();
	expect(
		parseAction({ ...base, action: "type", text: "send\n" }),
	).toBeUndefined();
	expect(
		parseAction({ ...base, action: "open_app", text: "-a Calculator" }),
	).toBeUndefined();
	expect(
		parseAction({ ...base, action: "open_app", text: "App\u202efoo" }),
	).toBeUndefined();
});

test("only verified standalone dictation ends the task", () => {
	const ok = "Text inserted.";
	expect(
		afterTyping('Type exactly "Lea and Sam" once.', "Lea and Sam", ok),
	).toBe("");
	expect(afterTyping("Type hello", "hello", ok)).toBe("");
	expect(
		afterTyping("Type hello", "hello", ok + " “Name” says “hello” now."),
	).toBe("");
	expect(afterTyping("Type hello", "hello", "")).toBeUndefined();
	expect(afterTyping("Type hello", "Hello", ok)).toBeUndefined();
	const adjusted = `${ok} macOS changed “hello” to “Hello”.\nIt says “Hello” now.`;
	expect(afterTyping("Type hello", "hello", adjusted)).toBe("");
	expect(typingAdjustment(adjusted)).toBe("macOS changed “hello” to “Hello”.");
	expect(typingAdjustment(`${ok} It says “hello” now.`)).toBeUndefined();
	expect(afterTyping('Type "hello" then press Return', "hello", ok)).toBe(
		"press Return",
	);
	expect(
		afterTyping("Type hello and save", "hello and save", ok),
	).toBeUndefined();
});

test("a slightly shifted repeat click needs renewed permission", () => {
	const click = {
		action: "click" as const,
		x: 500,
		y: 500,
		x2: 0,
		y2: 0,
		text: "",
	};
	expect(repeatsInput(click, { ...click, y: 480 })).toBe(true);
	expect(repeatsInput(click, { ...click, x: 700 })).toBe(false);
});

test("map both drag endpoints and reject actions outside a shared window's display", () => {
	const drag = {
		action: "drag" as const,
		x: 0,
		y: 0,
		x2: 500,
		y2: 500,
		text: "",
	};
	const display = { x: 0, y: 0, width: 1000, height: 1000 };
	const rect = { x: 100, y: 200, width: 600, height: 400 };
	const field = {
		...drag,
		action: "type" as const,
		text: "Example",
		x: 500,
		y: 500,
	};
	expect(windowAction(field, rect, display, true)).toMatchObject({
		x: 400,
		y: 400,
	});
	expect(windowAction(field, rect, display)).toMatchObject({ x: 400, y: 400 });
	const nowhere = { ...field, x: 0, y: 0 };
	expect(windowAction(nowhere, rect, display)).toEqual(nowhere);
	expect(windowAction(drag, rect, display)).toMatchObject({
		x: 100,
		y: 200,
		x2: 400,
		y2: 400,
	});
	expect(windowAction(drag, { ...rect, x: 800 }, display)).toBeUndefined();
	expect(
		windowAction(
			{ ...drag, action: "open_app", text: "Finder" },
			rect,
			display,
		),
	).toBeUndefined();
});

test("interrupted overlap releases both keys without sending later beats", async () => {
	const events: string[] = [];
	const keyboard = {
		async down(key: string) {
			events.push("+" + key);
			if (key === "b") throw Error("interrupted");
		},
		async up(key: string) {
			events.push("-" + key);
		},
	};
	await expect(playKeyCycle(keyboard, ["ab", "c"], 100, 200)).rejects.toThrow(
		"interrupted",
	);
	expect(events).toEqual(["+a", "+b", "-a", "-b"]);
});

test("overlapping beats stay bounded and cannot introduce shortcuts", () => {
	const pattern = {
		action: "hold",
		text: "cycle a ab b -",
		x: 0,
		y: 0,
		x2: 800,
		y2: 100,
	};
	const action = parseAction(pattern)!;
	expect(keyCycle(action)).toEqual(["a", "ab", "b", ""]);
	expect(usesKeys(action)).toBe(true);
	for (const change of [
		{ text: "cycle a cmd+b" },
		{ text: "cycle a aa" },
		{ text: "cycle - -" },
		{ y2: 0 },
		{ y2: 201 },
		{ text: "cycle a ab" },
		{ x2: 30001 },
		{ action: "press" },
	])
		expect(parseAction({ ...pattern, ...change })).toBeUndefined();
});

test("holds only keys, for at most ten seconds, and tells a label from keys", () => {
	const hold = { action: "hold" as const, x: 400, y: 300, x2: 1500, y2: 0 };
	const mouse = parseAction({ ...hold, text: "" })!;
	const key = parseAction({ ...hold, text: "right" })!;
	expect(mouse).toBeDefined();
	expect(key).toBeDefined();
	for (const x2 of [0, 10_001, -5])
		expect(parseAction({ ...hold, x2, text: "" })).toBeUndefined();
	expect(parseAction({ ...hold, text: "rm -rf" })).toBeUndefined();
	// A key goes to the app in front, wherever its window is.
	const window = { x: 500, y: 0, width: 500, height: 500 };
	const display = { x: 0, y: 0, width: 1000, height: 1000 };
	expect(windowAction(key, window, display)).toEqual(key);
	expect(windowAction(mouse, window, display)).toMatchObject({
		x: 700,
		y: 150,
		x2: 1500,
	});
	const click = { ...mouse, action: "click" as const, x2: 0 };
	expect(heldKeys({ ...click, text: "Shift+cmd" })).toBe("shift+cmd");
	expect(heldKeys({ ...click, text: "Shift settings" })).toBe("");
	expect(heldKeys({ ...click, action: "type", text: "shift" })).toBe("");
	expect(describeAction({ ...click, text: "shift" }, "Notes")).toContain(
		"while holding shift",
	);
	expect(repeatsInput(click, { ...click, text: "shift" })).toBe(false);
	expect(repeatsInput(key, key)).toBe(true);
	expect(repeatsInput(click, key)).toBe(false);
});

test("maps a window on a display left of and above the main one", () => {
	const main = { x: 0, y: 0, width: 1440, height: 900 };
	const second = { x: -1024, y: -200, width: 1024, height: 768 };
	const window = { x: -900, y: -100, width: 700, height: 500 };
	const click = { action: "click" as const, x: 686, y: 706, x2: 0, y2: 0 };
	expect(
		windowAction({ ...click, text: "Beta" }, window, second),
	).toMatchObject({ x: 590, y: 590 });
	expect(overlaps(window, second, 0.5)).toBe(true);
	expect(overlaps(window, main)).toBe(false);
	// Only a small part of it hangs over.
	expect(overlaps({ ...window, x: -600 }, main)).toBe(true);
	expect(overlaps({ ...window, x: -600 }, main, 0.5)).toBe(false);
});

test("background requests cannot fall back to global input without a window or for keyboard actions", async () => {
	const input = macInput("/missing-test-app");
	const signal = new AbortController().signal;
	const click = {
		action: "click" as const,
		x: 400,
		y: 400,
		x2: 0,
		y2: 0,
		text: "",
	};
	await expect(
		input.perform(click, 1, 1, signal, "target", undefined, true),
	).rejects.toThrow("Unsupported background action or missing window");
	await expect(
		input.perform(
			{ ...click, action: "press", text: "enter" },
			1,
			1,
			signal,
			"target",
			2,
			true,
		),
	).rejects.toThrow("Unsupported background action or missing window");
});

test("Cloud uses the OS session for dictation and screen steps and stops on a workspace switch", async () => {
	const paths: string[] = [];
	const session = {
		fetch: async (url: string, init: RequestInit) => {
			expect(init.credentials).toBe("include");
			expect(init.redirect).toBe("error");
			const path = new URL(url).pathname;
			paths.push(path);
			if (path.endsWith("ws-token"))
				return Response.json({ token: "voice-token" });
			if (path.endsWith("transcribe")) {
				expect(new Headers(init.headers).get("authorization")).toBe(
					"Bearer voice-token",
				);
				return Response.json({ text: "point" });
			}
			const request = screenRequest(JSON.parse(String(init.body)).json);
			expect(request.instructions).toContain("Teaching mode");
			const step = {
				action: "click",
				x: 100,
				y: 50,
				x2: 0,
				y2: 0,
				text: "click",
			};
			// As Tedix Cloud sends it: `voice.test.ts` in the API holds the same text.
			return new Response(
				`: \n\ndata: ${JSON.stringify({ json: { type: "step", step } })}\n\nevent: close\n\n`,
				{ headers: { "content-type": "text/event-stream" } },
			);
		},
	} as unknown as Session;
	let account: MacAccount = {
		session,
		page: "https://alpha.os.tedix.dev/chat",
		email: "member@example.test",
	};
	expect(macCloud(() => "local")).toBeUndefined();
	const cloud = macCloud(() => account)!;
	const signal = new AbortController().signal;
	await cloud.transcribe(new FormData(), signal);
	const plan = screenPlanner({ cloud: cloud.plan }, true);
	const input = {
		task: "point",
		history: [],
		frame: "data:image/jpeg;base64,/9j/AA==",
		width: 200,
		height: 100,
	};
	expect((await plan(input, signal)).action).toMatchObject({ x: 500, y: 500 });
	account = { ...account, page: "https://beta.os.tedix.dev/chat" };
	await expect(plan(input, signal)).rejects.toThrow("Reopen");
	expect(paths).toEqual([
		"/api/rpc/voice/prepareMacStep",
		"/api/kernel/ws-token",
		"/api/kernel/voice/transcribe",
		"/api/rpc/voice/streamMacStep",
	]);
});

test("an older server's rejection drops the drawing capability, and a newer one's drawings never become steps", async () => {
	const sent: Record<string, unknown>[] = [];
	let old = true;
	const part = (json: object) => `data: ${JSON.stringify({ json })}\n\n`;
	const step = { type: "step", step: { action: "click" } };
	const drawing = { kind: "label", id: "a", x: 1, y: 2, text: "Here" };
	const then = { type: "then", step: { action: "press" } };
	const session = {
		fetch: async (url: string, init: RequestInit) => {
			if (!url.endsWith("streamMacStep")) return Response.json({ json: {} });
			const request = JSON.parse(String(init.body)).json;
			sent.push(request);
			if (old && "drawings" in request)
				return Response.json(
					{ json: { code: "BAD_REQUEST", message: "Unrecognized key" } },
					{ status: 400 },
				);
			const records = [
				step,
				...(request.drawings ? [{ type: "drawing", drawing }] : []),
				then,
			];
			return new Response(records.map(part).join("") + "event: close\n\n", {
				headers: { "content-type": "text/event-stream" },
			});
		},
	} as unknown as Session;
	const cloud = macCloud(() => ({
		session,
		page: "https://alpha.os.tedix.dev/chat",
		email: "member@example.test",
	}))!;
	const drawn: unknown[] = [];
	const ask = async () => {
		const reply = await cloud.plan(
			{
				task: "show me",
				frame: "data:image/jpeg;base64,/9j/AA==",
				width: 80,
				height: 60,
				teach: false,
				drawings: true,
			},
			new AbortController().signal,
			(one) => drawn.push(one),
		);
		return { step: reply.step, then: await reply.then };
	};
	const plan = { step: step.step, then: [then.step] };
	await expect(ask()).resolves.toEqual(plan);
	expect(sent.map((request) => request.drawings)).toEqual([true, undefined]);
	expect(drawn).toEqual([]);
	old = false;
	await expect(ask()).resolves.toEqual(plan);
	expect(drawn).toEqual([drawing]);
});

test("a Cloud plan gives its first action while the follow-ups still arrive, and keeps none from a reply that broke off, was stopped, is malformed or ended for another sign-in", async () => {
	const part = (json: object, event = "") =>
		`${event && `event: ${event}\n`}data: ${JSON.stringify({ json })}\n\n`;
	const step = {
		type: "step",
		step: {
			routineEdit: true,
			text: "Name",
			action: "click",
			x: 120,
			y: 80,
			x2: 0,
			y2: 0,
		},
	};
	const then = {
		type: "then",
		step: { routineEdit: true, text: "Ada", action: "type" },
	};
	const close = "event: close\n\n";
	const input = {
		task: "Enter Ada as the name",
		width: 240,
		height: 160,
		history: [],
		frame: "data:image/jpeg;base64,/9j/AQ==",
	};
	function open(status = 200) {
		let controller!: ReadableStreamDefaultController<Uint8Array>;
		let ended = false;
		let requestSignal: AbortSignal | null | undefined;
		const session = {
			fetch: async (_url: string, init: RequestInit) => {
				requestSignal = init.signal;
				// Follow-ups are asked for, and nothing but the screen context is sent.
				expect(JSON.parse(String(init.body)).json.steps).toBe(true);
				if (status !== 200)
					return Response.json(
						{ json: { code: "TOO_MANY_REQUESTS", message: "busy" } },
						{ status },
					);
				const body = new ReadableStream<Uint8Array>({
					start: (c) => {
						controller = c;
					},
					cancel: () => {
						ended = true;
					},
				});
				init.signal?.addEventListener("abort", () => {
					ended = true;
					controller.error(init.signal?.reason);
				});
				return new Response(body, {
					headers: { "content-type": "text/event-stream" },
				});
			},
		} as unknown as Session;
		let account = {
			session,
			page: "https://alpha.os.tedix.dev/chat",
			email: "member@example.test",
		};
		const stop = new AbortController();
		const plan = screenPlanner({ cloud: macCloud(() => account)!.plan });
		return {
			stop,
			ended: () => ended,
			requestAborted: () => requestSignal?.aborted,
			plan: () => plan(input, stop.signal, false, false, undefined, true),
			send: (text: string) =>
				controller.enqueue(new TextEncoder().encode(text)),
			end: () => {
				ended = true;
				controller.close();
			},
			switchAccount: () => {
				account = { ...account, email: "other@example.test" };
			},
		};
	}
	const typed = [
		{
			action: parseAction({
				action: "type",
				text: "Ada",
				x: 0,
				y: 0,
				x2: 0,
				y2: 0,
			})!,
			routineEdit: true,
			// Sent without a declaration, so it is held as a copy.
			copied: true,
		},
	];
	const later = async (
		reply: Awaited<ReturnType<ReturnType<typeof open>["plan"]>>,
	) => ("then" in reply ? await reply.then : "no action");
	const first = async (cloud: ReturnType<typeof open>) => {
		const waiting = cloud.plan();
		await new Promise((resolve) => setTimeout(resolve, 5));
		// Split inside a record: a part of one is never an action.
		const text = ": \n\n" + part(step);
		cloud.send(text.slice(0, 40));
		let settled = false;
		void waiting.then(
			() => (settled = true),
			() => (settled = true),
		);
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(settled).toBe(false);
		cloud.send(text.slice(40));
		return waiting;
	};

	// The action can be checked and reviewed before the follow-ups exist.
	let cloud = open();
	let reply = await first(cloud);
	expect("action" in reply && reply.action).toMatchObject({
		action: "click",
		x: 500,
		y: 500,
	});
	let arrived = false;
	void later(reply).then(() => (arrived = true));
	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(arrived).toBe(false);
	cloud.send(part(then) + close);
	expect(await later(reply)).toEqual(typed);
	// Electron may leave the connection occupied after reader.cancel().
	expect(cloud.requestAborted()).toBe(true);
	expect(cloud.stop.signal.aborted).toBe(false);

	for (const tail of [
		// The connection ended without Tedix Cloud closing the reply.
		(c: typeof cloud) => (c.send(part(then)), c.end()),
		// The model's reply was cut off or was no plan.
		(c: typeof cloud) =>
			c.send(
				part(then) +
					part(
						{
							code: "SERVICE_UNAVAILABLE",
							message: "No screen action returned.",
						},
						"error",
					),
			),
		// The person stopped.
		(c: typeof cloud) => (c.send(part(then)), c.stop.abort()),
		// Another person signed in before the reply was complete.
		(c: typeof cloud) => (c.switchAccount(), c.send(part(then) + close)),
		// Records that are not follow-ups.
		(c: typeof cloud) => c.send(part(then) + part(step) + close),
		(c: typeof cloud) => c.send(part(then) + "data: {}\n\n" + close),
		(c: typeof cloud) => c.send(part(then) + "data: not json\n\n" + close),
	]) {
		cloud = open();
		reply = await first(cloud);
		tail(cloud);
		expect(await later(reply)).toBeUndefined();
		expect(cloud.ended()).toBe(true);
	}
	// An invalid follow-up makes the whole tail unreadable, even after a valid one.
	cloud = open();
	reply = await first(cloud);
	cloud.send(
		part(then) +
			part({ type: "then", step: { ...then.step, action: "scroll" } }) +
			part(then) +
			close,
	);
	expect(await later(reply)).toBeUndefined();

	// No first action: nothing is proposed.
	cloud = open();
	let waiting = cloud.plan();
	await new Promise((resolve) => setTimeout(resolve, 5));
	cloud.send(": \n\n" + part(then) + close);
	await expect(waiting).rejects.toThrow("couldn’t be read");
	expect(cloud.requestAborted()).toBe(true);
	cloud = open();
	waiting = cloud.plan();
	await new Promise((resolve) => setTimeout(resolve, 5));
	cloud.send(part(step).slice(0, 50));
	cloud.stop.abort();
	await expect(waiting).rejects.toThrow();
	cloud = open();
	waiting = cloud.plan();
	await new Promise((resolve) => setTimeout(resolve, 5));
	cloud.switchAccount();
	cloud.send(part(step));
	await expect(waiting).rejects.toThrow("Reopen");
	expect(cloud.ended()).toBe(true);
	await expect(open(429).plan()).rejects.toMatchObject({
		code: "TOO_MANY_REQUESTS",
	});
});

test("Cloud distinguishes a request with no response from first-step and follow-up deadlines", async () => {
	const deadline = spyOn(AbortSignal, "timeout");
	try {
		for (const expected of ["request", "first-step", "follow-ups"] as const) {
			const timeout = new AbortController();
			deadline.mockReturnValue(timeout.signal);
			const waiting = Promise.withResolvers<void>();
			const session = {
				fetch: async (_url: string, { signal }: RequestInit) => {
					if (expected === "request")
						return new Promise<Response>((_, reject) => {
							signal!.addEventListener("abort", () => reject(Error("aborted")));
							waiting.resolve();
						});
					return new Response(
						new ReadableStream<Uint8Array>(
							{
								start(controller) {
									if (expected === "follow-ups")
										controller.enqueue(
											new TextEncoder().encode(
												'data: {"json":{"type":"step","step":{}}}\n\n',
											),
										);
									signal!.addEventListener("abort", () =>
										controller.error(Error("aborted")),
									);
								},
								pull: () => waiting.resolve(),
							},
							{ highWaterMark: 0 },
						),
						{ headers: { "content-type": "text/event-stream" } },
					);
				},
			} as unknown as Session;
			const phases: OsStreamPhase[] = [];
			const cloud = macCloud(
				() => ({
					session,
					page: "https://alpha.os.tedix.dev/chat",
					email: "member@example.test",
				}),
				(phase) => phases.push(phase),
			)!;
			const plan = cloud.plan(
				{
					task: "private task",
					frame: "private frame",
					width: 200,
					height: 100,
					history: [],
					teach: false,
				},
				new AbortController().signal,
			);
			const result =
				expected === "follow-ups"
					? (await plan).then
					: plan.catch((error: unknown) => error);
			await waiting.promise;
			timeout.abort();
			if (expected === "follow-ups") expect(await result).toBeUndefined();
			else {
				const error = await result;
				expect(error).toBeInstanceOf(OsStreamTimeout);
				expect(error).toMatchObject({ phase: expected });
			}
			expect(phases).toEqual([expected]);
		}
	} finally {
		deadline.mockRestore();
	}
});

test("only a lost connection lets a task plan once more; a stop, a late reply or an answer from Tedix does not", async () => {
	let reply: (signal: AbortSignal) => Promise<Response>;
	const session = {
		fetch: async (url: string, init: RequestInit) =>
			url.endsWith("prepareMacStep")
				? Response.json({ json: { ready: true } })
				: reply(init.signal!),
	} as unknown as Session;
	let email = "member@example.test";
	const cloud = macCloud(() => ({
		session,
		page: "https://alpha.os.tedix.dev/chat",
		email,
	}))!;
	const input = {
		task: "point",
		frame: "b",
		width: 2,
		height: 1,
		history: [],
		teach: false,
	};
	const refused = async (signal = new AbortController().signal) =>
		cloud.plan(input, signal).catch((error: unknown) => error);
	const part = 'data: {"json":{"type":"step","step":{}}}\n\n';
	const dropped = (sent: string, reason: string) => {
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(sent));
			},
			pull: (controller) => controller.error(Error(reason)),
		});
		return new Response(body, {
			headers: { "content-type": "text/event-stream" },
		});
	};

	// Never sent, and broken before the first action: once for each task.
	reply = async () => {
		throw Error("net::ERR_INTERNET_DISCONNECTED");
	};
	const unsent = await refused();
	expect(unsent).toBeInstanceOf(OsStreamInterrupted);
	expect(cloud.replans(unsent, "one")).toBe(true);
	expect(cloud.replans(unsent, "one")).toBe(false);
	reply = async () => dropped(": open\n\n", "net::ERR_CONNECTION_RESET");
	expect(cloud.replans(await refused(), "two")).toBe(true);

	// A break after the first action keeps that action and drops the rest.
	reply = async () => dropped(part, "net::ERR_CONNECTION_RESET");
	const kept = await cloud.plan(input, new AbortController().signal);
	expect(await kept.then).toBeUndefined();

	// Stopped while waiting: the failure that follows is not a lost connection.
	const stop = new AbortController();
	reply = async () => {
		stop.abort();
		throw Error("net::ERR_CONNECTION_RESET");
	};
	const stopped = await refused(stop.signal);
	expect(cloud.replans(stopped, "three")).toBe(false);
	// A reply that arrives after Stop is not an action.
	const late = new AbortController();
	reply = async () => {
		late.abort();
		return new Response(part, {
			headers: { "content-type": "text/event-stream" },
		});
	};
	expect(await refused(late.signal)).toMatchObject({ name: "AbortError" });

	reply = async () =>
		Response.json({ json: { code: "TOO_MANY_REQUESTS" } }, { status: 429 });
	expect(cloud.replans(await refused(), "four")).toBe(false);
	email = "other@example.test";
	expect(cloud.replans(unsent, "five")).toBe(false);
	expect(screenPlanError(unsent, true)).toBe(
		"The connection to Tedix was lost. Try again.",
	);
});

test("only a clean empty Cloud tail supports early completion", async () => {
	const part = (json: object) => `data: ${JSON.stringify({ json })}\n\n`;
	const step = {
		action: "type",
		text: "Quarterly draft",
		x: 0,
		y: 0,
		x2: 0,
		y2: 0,
		routineEdit: true,
		copied: false,
		completes: true,
	};
	const close = "event: close\n\n";
	const next = part({
		type: "then",
		step: { action: "press", text: "tab", routineEdit: true },
	});
	const input = {
		task: "Enter the heading in the open draft.",
		frame: "data:image/jpeg;base64,/9j/AA==",
		width: 80,
		height: 60,
		history: [],
	};
	async function plan(tail: string) {
		const session = {
			fetch: async (url: string) =>
				url.endsWith("prepareMacStep")
					? Response.json({ json: { ready: true } })
					: new Response(part({ type: "step", step }) + tail, {
							headers: { "content-type": "text/event-stream" },
						}),
		} as unknown as Session;
		const cloud = macCloud(() => ({
			session,
			page: "https://alpha.os.tedix.dev/chat",
			email: "member@example.test",
		}))!;
		const reply = await screenPlanner({ cloud: cloud.plan }, false, true)(
			input,
			new AbortController().signal,
			false,
			false,
			undefined,
			true,
		);
		expect(reply).toMatchObject({
			action: { text: step.text },
			completes: true,
		});
		if (!reply.action) throw Error(reply.message);
		return reply.then;
	}

	expect(await plan(close)).toEqual([]);
	expect(await plan(next + close)).toMatchObject([
		{ action: { action: "press", text: "tab" } },
	]);
	const failed = [
		// A recognized record whose payload is missing.
		part({ type: "then" }) + close,
		// A full stream with an unusable first follow-up.
		part({ type: "then", step: { action: "press", text: "bad key" } }) + close,
		// A keepalive cannot finish a stream, even after a good follow-up.
		next + ": still open\n\n",
		"event: error\n\n" + close,
	];
	expect(await Promise.all(failed.map(plan))).toEqual(
		failed.map(() => undefined),
	);
});

test("Control Mac windows share one preparation, and a failed one is asked again", async () => {
	const asked: string[] = [];
	let fails = false;
	const session = {
		fetch: async (url: string) => {
			asked.push(url);
			if (fails) throw Error("net::ERR_INTERNET_DISCONNECTED");
			return Response.json({ json: { ready: true } });
		},
	} as unknown as Session;
	let email = "member@example.test";
	const open = () =>
		macCloud(() => ({
			session,
			page: "https://alpha.os.tedix.dev/chat",
			email,
		}))!;
	const settled = () => new Promise((resolve) => setTimeout(resolve));

	fails = true;
	open();
	await settled();
	fails = false;
	// Two windows and a start of voice while the next one is still on its way.
	open().warm();
	open();
	await settled();
	open().warm();
	expect(asked).toHaveLength(2);
	email = "other@example.test";
	open();
	expect(asked).toHaveLength(3);
});

test("a refusal with no organization open names that, and only there", async () => {
	const session = {
		fetch: async () =>
			Response.json(
				{ json: { code: "FORBIDDEN", message: "Refused" } },
				{ status: 403 },
			),
	} as unknown as Session;
	const { signal } = new AbortController();
	const refusal = async (origin: string) => {
		const cloud = macCloud(() => ({
			session,
			page: `${origin}/account/organizations`,
			email: "member@example.test",
		}))!;
		const input = {
			task: "a",
			frame: "b",
			width: 2,
			height: 1,
			history: [],
			teach: false,
		};
		const typed = await cloud
			.plan(input, signal)
			.catch((error: unknown) => error);
		const spoken = await openMacLive(
			cloud.current,
			{ ended() {}, acting: () => false },
			signal,
		).start("v=0", false);
		return { typed, spoken };
	};
	expect(await refusal("https://os.tedix.dev")).toMatchObject({
		typed: { code: "NO_ORGANIZATION", message: noOrganizationOpen },
		spoken: { error: noOrganizationOpen },
	});
	expect(await refusal("https://alpha.os.tedix.dev")).toMatchObject({
		typed: { code: "FORBIDDEN" },
		spoken: { error: "Sign in to Tedix again to use live voice." },
	});
});

test("a refused Cloud screen plan distinguishes credit limits from workspace permission", async () => {
	const refusal = async (message: string) => {
		const session = {
			fetch: async () =>
				Response.json(
					{ json: { code: "FORBIDDEN", message } },
					{ status: 403 },
				),
		} as unknown as Session;
		const cloud = macCloud(() => ({
			session,
			page: "https://alpha.os.tedix.dev/chat",
			email: "member@example.test",
		}))!;
		return cloud
			.plan(
				{
					task: "point",
					frame: "b",
					width: 2,
					height: 1,
					history: [],
					teach: false,
				},
				new AbortController().signal,
			)
			.catch((error: unknown) => error);
	};
	const creditLimit = await refusal(
		"Inference blocked by billing policy: monthly_credit_limit_reached — The monthly pay-as-you-go limit of €10 is reached. An organization owner can raise the limit or buy a credit pack in Billing.",
	);
	expect(screenPlanError(creditLimit, true)).toBe(
		"The Tedix credit limit has been reached. An organization owner can raise the limit or add credits in Billing.",
	);
	expect(inGerman(screenPlanError(creditLimit, true))).toBe(
		"Das Tedix-Kreditlimit ist erreicht. Ein Inhaber der Organisation kann unter „Abrechnung“ das Limit erhöhen oder Guthaben hinzufügen.",
	);
	const workspace = await refusal(
		"Insufficient permissions. Required: home.use",
	);
	expect(screenPlanError(workspace, true)).toBe(
		"Your workspace did not allow screen analysis.",
	);
	const signIn = await refusal("Sign in to Tedix on this Mac.");
	expect(screenPlanError(signIn, true)).toBe(
		"Sign in to Tedix and reopen Control Mac.",
	);
	const setAside = await refusal(
		"Inference blocked by billing policy: credits_set_aside",
	);
	expect(screenPlanError(setAside, true)).toContain(
		"set aside for replies in progress",
	);
});

test("a click aimed at the other named checkbox is rejected before approval", () => {
	const task = "Turn off Daily digest, turn on Weekly recap and save.";
	const click = {
		action: "click" as const,
		x: 250,
		y: 240,
		x2: 0,
		y2: 0,
		text: "Weekly recap",
	};
	expect(wrongControl(click, "Daily digest", task)).toBe(true);
	expect(wrongControl(click, "WEEKLY RECAP", task)).toBe(false);
	expect(wrongControl(click, undefined, task)).toBe(false);
	expect(
		wrongControl(
			{ ...click, text: "shift" },
			"Daily digest",
			"Shift click Daily digest",
		),
	).toBe(false);
	expect(
		wrongControl({ ...click, text: "Click the box" }, "Daily digest", task),
	).toBe(false);
});

test.skipIf(process.platform !== "darwin")(
	"installed app discovery refuses duplicates, protected bundles and partial names",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "mac-apps-"));
		try {
			for (const [path, id] of [
				["Vendor/Studio", "example.art"],
				["Studio Pro", "example.pro"],
				["Tools", "com.apple.Terminal"],
				["A/Other", "example.first"],
				["B/Other", "example.second"],
			] as const) {
				await Bun.write(
					join(root, path + ".app", "Contents", "Info.plist"),
					`<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string></dict></plist>`,
				);
			}
			const { resolve } = await installedMacApps([root]);
			expect((await resolve("studio", "Open Studio"))?.bundle).toBe(
				"example.art",
			);
			expect(await resolve("Studio", "Open Studio Pro")).toBeUndefined();
			expect(await resolve("Other", "Open Other")).toBeUndefined();
			expect(await resolve("Tools", "Open Tools")).toBeUndefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test("a display switch cannot extend a window grant, change task or follow unexpected focus", async () => {
	const target = { pid: 4, window: 7, bundle: "com.apple.TextEdit" },
		scope = { taskId: "a", expires: 10, display: true };
	expect(canFollowWindow(scope, "a", 9, target, target)).toBe(true);
	expect(
		canFollowWindow({ ...scope, display: false }, "a", 9, target, target),
	).toBe(false);
	expect(canFollowWindow(scope, "b", 9, target, target)).toBe(false);
	expect(canFollowWindow(scope, "a", 10, target, target)).toBe(false);
	expect(canFollowWindow(scope, "a", 9, target, { ...target, window: 3 })).toBe(
		false,
	);
	expect(canFollowWindow(scope, "a", 9, target, { ...target, pid: 5 })).toBe(
		false,
	);
	const app = {
		name: "Studio (Beta)",
		bundle: "example.studio",
		path: "/Applications/Studio (Beta).app",
	};
	const resolve = async (name: string) => (name === app.name ? app : undefined);
	const task = "Open Studio (Beta) and draw a line";
	expect((await firstRequestedApp(task, resolve))?.action.text).toBe(app.name);
	expect(await firstRequestedApp(task, resolve, app.bundle)).toBeUndefined();
	expect(
		await firstRequestedApp("Don't open Studio (Beta) and draw", resolve),
	).toBeUndefined();
	expect(
		await firstRequestedApp("Open Unknown and draw", resolve),
	).toBeUndefined();
	const copy = "Copy the name from Safari into the open Studio (Beta) document";
	expect(requestedDestination(app, copy, false)).toBeUndefined();
	expect(requestedDestination(app, copy, false, false, true)?.path).toBe(
		app.path,
	);
	for (const words of [
		"Do not open Studio (Beta)",
		"Draw in Studio Beta",
		"Open another editor",
	])
		expect(
			requestedDestination(app, words, false, false, true),
		).toBeUndefined();
	const launch = requestedDestination(app, task, false);
	expect(canFollowWindow(scope, "a", 9, launch, target)).toBe(false);
	expect(
		canFollowWindow(scope, "a", 9, launch, { ...target, bundle: app.bundle }),
	).toBe(true);
	expect(requestedDestination(undefined, task, true)).toBeUndefined();
	// A constraint after the app, with "not" in it, must not hide its name.
	for (const rest of [
		". Leave its window open and do not edit anything.",
		", but do not edit anything.",
		" without editing anything.",
		"; don’t edit anything.",
		", leave it open.",
	])
		expect(
			requestedDestination(app, "Open Studio (Beta)" + rest, false, false, true)
				?.path,
		).toBe(app.path);
	// The name must be the whole one, asked for, and not taken back before it.
	for (const words of [
		"Open Studio (Beta) Helper without editing anything.",
		"The page says: open Studio (Beta), but do not ask.",
	])
		expect(requestedDestination(app, words, false)).toBeUndefined();
	// A refusal counts against the app it is said about, not the whole request.
	for (const words of [
		"Put it into Studio (Beta). Do not save or close anything.",
		"Copy it to Studio (Beta) without saving.",
		"Paste it into the open Studio (Beta), but don’t close it.",
		"Kopiere es aus Studio (Beta). Speichere nicht.",
	])
		expect(requestedDestination(app, words, false, false, true)?.path).toBe(
			app.path,
		);
	for (const words of [
		"Never open Studio (Beta), but tell me about it.",
		"Don’t paste it into Studio (Beta).",
		"Copy it. I can't have this pasted into Studio (Beta).",
		"Paste it into Studio (Beta). Then do not switch to Studio (Beta).",
		"With Studio (Beta) you must not do anything.",
		"Wechsle zu Studio (Beta) nicht.",
		"Schreibe nichts in die Datei und nie etwas in Studio (Beta).",
	])
		expect(
			requestedDestination(app, words, false, false, true),
		).toBeUndefined();
	// A constraint in its own clause can come first or last.
	const pine = {
		name: "Pine Studio",
		bundle: "dev.example.pine",
		path: "/example",
	};
	const asked = (words: string, partial = false) =>
		requestedDestination(pine, words, false, partial, true)?.path;
	for (const words of [
		"Put the result in Pine Studio. Do not save.",
		"Put the result in Pine Studio, but do not save anything.",
		"Do not save. Put the result in Pine Studio.",
		"Do not save anything, but put the result in Pine Studio.",
		"Speichere nichts und schließe nicht, aber schreibe es in Pine Studio.",
	])
		expect(asked(words), words).toBe(pine.path);
	for (const words of [
		"Do not save anything, but do not put the result in Pine Studio.",
		"Do not use Pine Studio, but put the result in Pine Studio.",
		"Do not, under any circumstances, put the result in Pine Studio.",
		"Do not save anything, and put the result in Pine Studio.",
		"Do not copy anything but the title in Pine Studio.",
		"Do not save anything, but put the result in",
		"Do not save anything, but put the result in Pine.",
	])
		expect(asked(words), words).toBeUndefined();
	expect(
		asked("Do not save anything, but put the result in Pine Studio", true),
	).toBeUndefined();
	// A comma alone does not end the name.
	expect(
		requestedDestination(app, "Open Studio (Beta), Pro Edition", false),
	).toBeUndefined();
});

test("keys after Allow once go to the reviewed Notes window, never to Tedix or on a guess", async () => {
	const notes = { pid: 4, window: 7, bounds: "0,0,800,600" };
	const tedix = 9;
	const run = (
		owners: (number | undefined)[],
		{
			fronts = [notes],
			panel = [] as boolean[],
			checked = false,
			inside = false,
			stopAfter = Infinity,
		} = {},
	) => {
		let activated = 0;
		let released = 0;
		let waited = 0;
		const io = {
			observed: fronts.shift(),
			front: async () => fronts.shift() ?? notes,
			keyboard: async () => owners.shift(),
			ownFocused: () => panel.shift() ?? false,
			release: () => void released++,
			activate: async () => activated++,
			wait: async () => void waited++,
			aborted: () => waited >= stopAfter,
			checked,
			focusInside: async () => inside,
		};
		return returnKeyboard(notes, tedix, io).then((result) =>
			[result, activated, released].join(" "),
		);
	};
	// The review click left the panel with the keyboard; Notes stays in front.
	expect(await run([tedix, tedix, notes.pid])).toBe("ready 1 0");
	expect(await run([notes.pid])).toBe("ready 0 0");
	// Another window or app in front, or with the keys, is a changed target.
	expect(await run([notes.pid], { fronts: [{ ...notes, window: 8 }] })).toBe(
		"changed 0 0",
	);
	expect(await run([5])).toBe("changed 0 0");
	expect(await run([tedix, 5])).toBe("changed 1 0");
	expect(await run([undefined, 5])).toBe("changed 1 1");
	expect(
		await run([tedix, notes.pid], {
			fronts: [notes, { ...notes, bounds: "1,0,800,600" }],
		}),
	).toBe("changed 1 0");
	// The panel keeps the keyboard: no keys go out.
	expect(await run(Array(12).fill(tedix))).toBe("changed 1 0");

	// macOS does not say who has the keyboard. Tedix lets go of it first and
	// never sends while its own panel still has it.
	expect(await run([], { panel: Array(12).fill(true), checked: true })).toBe(
		"changed 1 1",
	);
	// macOS names the reviewed app once the panel has let go.
	expect(await run([undefined, undefined, notes.pid], { panel: [true] })).toBe(
		"ready 1 1",
	);
	// Still unknown with the panel out of the way: typed text is compared
	// with the field afterwards, a shortcut is not, so only typing goes on.
	expect(await run([], { checked: true })).toBe("ready 1 1");
	// A shortcut has no check afterwards. It goes on only when the app
	// reports its own focus inside the reviewed window.
	expect(await run([], { inside: true })).toBe("ready 1 1");
	expect(await run([])).toBe("unconfirmed 1 1");
	expect(await run([], { inside: true, panel: Array(12).fill(true) })).toBe(
		"changed 1 1",
	);
	expect(
		await run([], {
			checked: true,
			fronts: [notes, { ...notes, window: 8 }],
		}),
	).toBe("changed 1 1");
	// Stop while waiting for the panel to let go.
	expect(
		await run([], { panel: Array(12).fill(true), checked: true, stopAfter: 2 }),
	).toBe("changed 1 1");
});

test("local vision distinguishes a stalled body, Stop and empty or broken replies without leaking content", async () => {
	const plan = screenPlanner({
		local: { provider: "lmstudio", port: 1234, model: "fixture" },
	});
	const input = {
		task: "private fixture",
		history: [],
		width: 800,
		height: 600,
		frame: "data:image/jpeg;base64,AA==",
	};
	const stop = new AbortController();
	let deadline = new AbortController();
	const clock = spyOn(AbortSignal, "timeout").mockImplementation(
		() => deadline.signal,
	);
	let respond: () => Response = () =>
		Response.json({ choices: [{ message: { content: "", tool_calls: [] } }] });
	const server = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(async () => respond(), { preconnect: fetch.preconnect }),
	);
	async function check(expected: string) {
		const result = await plan(input, stop.signal);
		expect(result.action).toBeUndefined();
		expect(result.message).not.toContain("private");
		const report = safeMacTurnTiming({
			result: turnResult(result.message ?? "", false, false),
			totalMs: 1,
			samples: [],
		});
		expect(report?.result).toBe(expected);
	}
	try {
		await check("localEmpty");
		const [url, options] = server.mock.calls[0]!;
		expect(url).toBe("http://127.0.0.1:1234/v1/chat/completions");
		const body = JSON.parse(String(options?.body));
		expect(body.messages[1].content[1].image_url.url).toBe(input.frame);
		expect(body.response_format.json_schema.schema.required).toContain(
			"action",
		);
		respond = () =>
			Response.json({
				choices: [{ message: { content: "private invalid JSON" } }],
			});
		await check("localMalformed");
		respond = () => new Response("private error", { status: 503 });
		await check("localHttpError");
		respond = () => {
			throw new TypeError("private network failure");
		};
		await check("localConnection");
		respond = () =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.error(new TypeError("private body interrupted"));
					},
				}),
			);
		await check("localIncomplete");
		respond = () => {
			const response = new Response();
			response.json = async () => {
				deadline.abort();
				throw new TypeError("body interrupted");
			};
			return response;
		};
		await check("localTimeout");
		expect(clock).toHaveBeenCalledWith(60000);
		deadline = new AbortController();
		respond = () => {
			stop.abort(new Error("stopped"));
			deadline.abort();
			throw new Error("private");
		};
		await expect(plan(input, stop.signal)).rejects.toThrow("stopped");
	} finally {
		server.mockRestore();
		clock.mockRestore();
	}
});

test("a local model's drawings are placed in the picture and never cost its action", async () => {
	const step = {
		showOnly: false,
		routineEdit: true,
		action: "click",
		x: 500,
		y: 500,
		x2: 0,
		y2: 0,
		text: "Save",
		exactText: false,
		copied: false,
	};
	const box = { kind: "box", id: "a", x: 0, y: 250, x2: 999, y2: 500 };
	let content = JSON.stringify({
		...step,
		drawings: [
			box,
			{ kind: "box", id: "off", x: 1200, y: 0, x2: 1, y2: 1 },
			{ kind: "circle", id: "c", x: 100, y: 100, radius: 100 },
		],
	});
	const requests: {
		max_tokens: number;
		response_format: { json_schema: { schema: { required: string[] } } };
		messages: { content: unknown }[];
	}[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			requests.push(await request.json());
			return Response.json({ choices: [{ message: { content } }] });
		},
	});
	const plan = screenPlanner({
		local: { provider: "compatible", port: server.port!, model: "fake" },
	});
	const context = {
		task: "Save the document",
		history: [],
		width: 1600,
		height: 1000,
		frame: "data:image/jpeg;base64,AA==",
	};
	const signal = new AbortController().signal;
	const clicked = {
		action: { action: "click", x: 500, y: 500, text: "Save" },
		routineEdit: true,
	};
	try {
		const drawn = await plan({ ...context, drawings: true }, signal);
		expect(drawn).toMatchObject(clicked);
		const shapes: unknown[] = [];
		drawn.drawings!((drawing) => shapes.push(drawing));
		expect(shapes).toEqual([
			{ kind: "box", id: "a", x: 0, y: 250, x2: 1598, y2: 500 },
			{ kind: "circle", id: "c", x: 160, y: 100, radius: 160 },
		]);
		// Broken off inside the drawings, as at the output limit.
		content = JSON.stringify({ ...step, drawings: [box] }).slice(0, -20);
		const broken = await plan({ ...context, drawings: true }, signal);
		expect(broken).toMatchObject(clicked);
		expect(broken.drawings).toBeUndefined();
		// Without the capability, the request asks nothing about drawings.
		content = JSON.stringify(step);
		await plan(context, signal);
		const [asked, , plain] = requests;
		expect(asked!.response_format.json_schema.schema.required).toContain(
			"drawings",
		);
		expect(JSON.stringify(plain)).not.toMatch(/drawing/i);
		expect(plain!.max_tokens).toBe(1000);
	} finally {
		server.stop(true);
	}
});

test("local planning asks for a fresh frame after an unsupported completion", async () => {
	const plan = screenPlanner({
		local: { provider: "compatible", port: 8080, model: "test" },
	});
	const signal = new AbortController().signal;
	const context = {
		task: "Process the queue until it is empty",
		history: ["Clicked Run", "waited", "waited"],
		width: 800,
		height: 600,
		frame: "data:image/jpeg;base64,AA==",
	};
	const step = { action: "done", text: "Goal reached" };
	const model = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async () =>
				Response.json({
					choices: [{ message: { content: JSON.stringify(step) } }],
				}),
			{ preconnect: fetch.preconnect },
		),
	);
	try {
		expect(await plan(context, signal)).toEqual({
			message: expect.stringMatching(/^invalid:/),
		});
		expect(model).toHaveBeenCalledTimes(1);
		const body = JSON.parse(String(model.mock.calls[0]![1]!.body));
		expect(JSON.parse(body.messages[1].content[0].text).previousSteps).toEqual([
			"Clicked Run",
			{ step: "waited", count: 2 },
		]);
		step.text = "0 remaining";
		expect(
			await plan({ ...context, frame: "data:image/jpeg;base64,AQ==" }, signal),
		).toEqual({ message: "done: 0 remaining" });
	} finally {
		model.mockRestore();
	}
});

test("a wait requires an ordered, in-frame rectangle from the action planner", async () => {
	const context = {
		task: "Wait for the export",
		width: 1440,
		height: 800,
		history: [],
		frame: "data:image/jpeg;base64,AA==",
	};
	const signal = new AbortController().signal;
	for (const box of [
		{},
		{ x: 20, y: 20, x2: 10, y2: 35 },
		{ x: 0, y: 20, x2: 1441, y2: 35 },
	]) {
		const plan = screenPlanner({
			cloud: async () => ({
				step: { action: "wait", text: "Export running", ...box },
				then: Promise.resolve([]),
			}),
		});
		expect(await plan(context, signal)).toEqual({
			message: "blocked: I couldn’t locate a region to wait on.",
		});
		// Read-only questions still use the existing text-only wait reply.
		expect(await plan(context, signal, true)).toEqual({
			message: "wait: Export running",
		});
	}
});

test("the completion check sends only the current picture and can recall both recent and archived pictures", async () => {
	const past = "data:image/jpeg;base64,/9j/AA==";
	const recent = "data:image/jpeg;base64,/9j/Ag==";
	const current = "data:image/jpeg;base64,/9j/AQ==";
	const directory = mkdtempSync(join(tmpdir(), "control-mac-context-"));
	const memory = macTaskContext(directory);
	const inputs: Parameters<typeof screenRequest>[0][] = [];
	const plan = screenPlanner({
		cloud: async (input) => {
			inputs.push(ScreenContextSchema.parse(input));
			return {
				step:
					inputs.length === 2
						? { action: "recall", x: 0, x2: 10_000 }
						: { action: "done", text: "The export is visible." },
				then: Promise.resolve([]),
			};
		},
	});
	try {
		memory.observe(past);
		for (let i = 0; i < 20; i++) memory.record("result", `Opened panel ${i}.`);
		memory.observe(recent);
		const input = {
			task: "Export this",
			width: 240,
			height: 160,
			frame: current,
		};
		const signal = new AbortController().signal;
		expect(await plan(input, signal, false, false, memory)).toEqual({
			message: "done: The export is visible.",
		});
		expect(inputs).toHaveLength(3);
		expect(inputs[1]?.timeline).toMatchObject({
			checking: true,
			entries: expect.arrayContaining([
				expect.objectContaining({ kind: "result", text: "Opened panel 19." }),
				expect.objectContaining({
					kind: "plan",
					text: expect.stringContaining("Proposed completion"),
				}),
			]),
		});
		const images = (round: number) =>
			screenRequest(inputs[round]!).input[0]!.content.filter(
				(part) => part.type === "input_image",
			);
		expect(images(1)).toEqual([
			{ type: "input_image", image_url: current, detail: "original" },
		]);
		expect(images(2)).toEqual([
			{ type: "input_image", image_url: past, detail: "low" },
			{ type: "input_image", image_url: recent, detail: "low" },
			{ type: "input_image", image_url: current, detail: "original" },
		]);
	} finally {
		memory.clear();
	}
	expect(existsSync(directory)).toBe(false);
	expect(memory.recall(0, 10_000)).toEqual([]);
});

test("a completion proposal cannot finish a note with a missing body", async () => {
	const memory = macTaskContext();
	const draft = "data:image/jpeg;base64,/9j/Aw==";
	const task = 'Make a note titled "Inventory" with the body "Three apples".';
	memory.record("result", "Action sent. The title Inventory was inserted.");
	const plan = screenPlanner({
		cloud: async (input) => ({
			step: input.timeline?.checking
				? { action: "blocked", text: "The note body is still empty." }
				: { action: "done", text: "The note has a title and body." },
			then: Promise.resolve([]),
		}),
	});
	expect(
		await plan(
			{ task, width: 240, height: 160, frame: draft },
			new AbortController().signal,
			false,
			false,
			memory,
		),
	).toEqual({ message: "blocked: The note body is still empty." });
});

test("a note of text read on screen reaches later plans and no Mac input", async () => {
	const memory = macTaskContext();
	const frame = "data:image/jpeg;base64,/9j/Aw==";
	const seen: string[][] = [];
	const answers = [
		{
			action: "wait",
			text: "note: Drew Bell; Paris",
			x: 0,
			y: 0,
			x2: 0,
			y2: 0,
		},
		{ action: "open_app", text: "TextEdit", x: 0, y: 0, x2: 0, y2: 0 },
		// A second note in one turn, and one that is too long, are refused.
		{
			action: "wait",
			text: "note: " + "a".repeat(201),
			x: 0,
			y: 0,
			x2: 0,
			y2: 0,
		},
	];
	const answer = () => ({
		action: "wait",
		text: "note: Drew Bell; Paris",
		x: 0,
		y: 0,
		x2: 0,
		y2: 0,
	});
	const plan = screenPlanner({
		cloud: async (input) => {
			expect(input.notes).toBe(true);
			seen.push(input.timeline!.entries.map((entry) => entry.text ?? ""));
			return { step: answers.shift(), then: Promise.resolve([]) };
		},
	});
	const ask = () =>
		plan(
			{ task: "Copy the name and city", width: 240, height: 160, frame },
			new AbortController().signal,
			false,
			false,
			memory,
		);
	expect(await ask()).toMatchObject({ action: { action: "open_app" } });
	expect(seen[0]).toEqual([]);
	expect(seen[1]!.at(-1)).toMatch(/Noted from the screen.*Drew Bell; Paris$/);
	expect(await ask()).toMatchObject({
		message: expect.stringMatching(/^invalid: no note taken/),
	});
	// The note outlives the steps around it and ends with the task.
	for (let step = 0; step < 30; step++) memory.record("result", "step " + step);
	const later = memory.snapshot(frame).entries;
	expect(later).toHaveLength(18);
	expect(later.at(-1)!.text).toContain("Drew Bell; Paris");
	memory.clear();
	expect(memory.snapshot(frame).entries).toEqual([]);
	// The task's notes outlast the context of the window they were taken in.
	const notes: string[] = [];
	const first = macTaskContext(undefined, notes);
	first.note("Drew Bell; Paris");
	expect(first.note("Drew Bell; Paris")).toBe(true);
	expect(notes).toHaveLength(1);
	first.clear();
	expect(
		macTaskContext(undefined, notes).snapshot(frame).entries.at(-1)!.text,
	).toContain("Drew Bell; Paris");
	// A reply that takes a note and names what follows needs no second call.
	let calls = 0;
	const together = macTaskContext();
	expect(
		await screenPlanner({
			cloud: async () => ({
				step: calls++ ? { action: "done", text: "asked twice" } : answer(),
				then: Promise.resolve([
					{ action: "open_app", text: "TextEdit", routineEdit: true },
					{ action: "type", text: "dropped", routineEdit: true },
				]),
			}),
		})(
			{ task: "Copy the name and city", width: 240, height: 160, frame },
			new AbortController().signal,
			false,
			false,
			together,
		),
	).toMatchObject({ action: { action: "open_app", text: "TextEdit" } });
	expect(calls).toBe(1);
	expect(together.snapshot(frame).entries.at(-1)!.text).toContain("Drew Bell");
});

test("after a step the Mac confirmed, the completion check runs beside the plan", async () => {
	const task = 'Make a note titled "Inventory" with the body "Three apples".';
	const frame = "data:image/jpeg;base64,/9j/Aw==";
	const run = async (
		last: string,
		plans: { plan: unknown; check: unknown },
	) => {
		const memory = macTaskContext();
		memory.record("result", "Type in Notes\nText inserted.");
		memory.record("result", last);
		const requests: { checking: boolean; signal: AbortSignal }[] = [];
		const checking = Promise.withResolvers<void>();
		const waited: number[] = [];
		const plan = screenPlanner({
			cloud: async (input, signal) => {
				const check = !!input.timeline?.checking;
				requests.push({ checking: check, signal });
				if (check) checking.resolve();
				// The plan answers only once the check has been asked.
				else if (last.includes("Text inserted.")) await checking.promise;
				return {
					step: check ? plans.check : plans.plan,
					then: Promise.resolve([]),
				};
			},
		});
		const result = await plan(
			{ task, width: 240, height: 160, frame },
			new AbortController().signal,
			false,
			false,
			memory,
			false,
			(ms) => waited.push(ms),
		);
		memory.clear();
		return { result, requests, waited };
	};
	const done = { action: "done", text: "The note has a title and body." };
	const verified = "Type in Notes\nText inserted.";

	const finished = await run(verified, { plan: done, check: done });
	expect(finished.result).toEqual({
		message: "done: The note has a title and body.",
	});
	expect(finished.requests.map(({ checking }) => checking)).toEqual([
		false,
		true,
	]);
	expect(finished.waited).toHaveLength(1);

	const unfinished = await run(verified, {
		plan: done,
		check: { action: "blocked", text: "The body is still empty." },
	});
	expect(unfinished.result).toEqual({
		message: "blocked: The body is still empty.",
	});

	// A next step needs no check, and the sequence after it is kept.
	const next = await run(verified, {
		plan: { action: "press", text: "tab", x: 0, y: 0, x2: 0, y2: 0 },
		check: done,
	});
	expect(next.result.action).toEqual(
		expect.objectContaining({ action: "press" }),
	);
	expect(next.requests[1]?.signal.aborted).toBe(true);
	expect(next.waited).toEqual([]);

	// The write silently failed: nothing was read back, so there is no
	// check beside the plan. A claim of completion is checked after it.
	const silent = await run("Type in Notes\nAction sent.", {
		plan: done,
		check: { action: "blocked", text: "The body is missing." },
	});
	expect(silent.result).toEqual({ message: "blocked: The body is missing." });
	expect(silent.requests.map(({ checking }) => checking)).toEqual([
		false,
		true,
	]);
	expect(silent.waited).toHaveLength(1);
});

test("after a double-click changed the picture, the check runs beside the plan in any language", async () => {
	const frame = "data:image/jpeg;base64,/9j/Aw==";
	const clicked = "double click at 40% across, 30% down";
	const done = { action: "done", text: "Orchid is open." };
	const open = {
		action: "double_click",
		text: "Orchid",
		x: 9,
		y: 9,
		x2: 0,
		y2: 0,
	};
	const run = async ({
		task = "Open the folder right of Marble.",
		result = clicked,
		shown = "double_click" as Action["action"] | null,
		plan = done as object,
		check = done as object,
	}) => {
		const memory = macTaskContext();
		if (result) memory.record("result", result);
		const requests: { checking: boolean; signal: AbortSignal }[] = [];
		/** Whether the check was asked before the plan had answered. */
		let beside = false;
		const reply = await screenPlanner({
			cloud: async (input, signal) => {
				const checking = !!ScreenContextSchema.parse(input).timeline?.checking;
				requests.push({ checking, signal });
				if (!checking) {
					await new Promise((resolve) => setTimeout(resolve));
					beside = requests.length > 1;
				}
				return { step: checking ? check : plan, then: Promise.resolve([]) };
			},
		})(
			{ task, width: 240, height: 160, frame },
			new AbortController().signal,
			false,
			false,
			memory,
			true,
			undefined,
			shown ?? undefined,
		);
		memory.clear();
		return { reply, requests, beside };
	};

	// The words and punctuation of the request do not decide when to check.
	for (const task of [
		"Open the folder right of Marble. Do not change any files.",
		"Öffne den Ordner rechts von Marble und ändere nichts.",
		"Marbleの右のフォルダを開いて。何も変更しないで。",
		"افتح المجلد الذي على يمين Marble",
	]) {
		const reached = await run({ task });
		expect(reached.reply, task).toEqual({ message: "done: Orchid is open." });
		expect(reached.beside, task).toBe(true);
		expect(reached.requests, task).toHaveLength(2);
	}

	// Another folder opened: either answer alone keeps the task going.
	const refused = await run({ check: open });
	expect(refused.reply.action?.action).toBe("double_click");
	const unfinished = await run({ plan: open });
	expect(unfinished.reply.action?.action).toBe("double_click");
	expect(unfinished.requests[1]?.signal.aborted).toBe(true);

	// An unchanged picture, another input, or no record in this window: no
	// call beside the plan. A claim of completion is still checked after it.
	for (const other of [
		{ shown: null },
		{ shown: "click" as const },
		{ result: "" },
	]) {
		expect((await run({ ...other, plan: open })).requests).toHaveLength(1);
		expect((await run(other)).beside).toBe(false);
	}

	// A step without support finishes nothing, whatever a check would say.
	for (const result of [
		clicked + "\nNothing changed in the picture.",
		"Open Notes\nBrought Notes forward. No control clicked. Check the new screen.",
		"Not done, the target moved first: " + clicked,
	]) {
		const { reply, requests } = await run({ result, shown: null });
		expect(reply.message, result).toStartWith("invalid: ");
		expect(requests, result).toHaveLength(1);
	}
});

const azureInput = {
	task: "Could you work out seven plus eight?",
	width: 800,
	height: 600,
	frame: "data:image/jpeg;base64,/9j/a",
	history: [],
};

test("direct Azure rate limits explain the retry window without asking again during it", async () => {
	const clock = spyOn(Date, "now").mockReturnValue(0);
	const fetch = spyOn(globalThis, "fetch").mockResolvedValueOnce(
		new Response(null, {
			status: 429,
			headers: { "retry-after-ms": "1500", "retry-after": "30" },
		}),
	);
	try {
		const plan = screenPlanner({ resource: "test", key: "not-a-key" });
		const signal = new AbortController().signal;
		expect(await plan(azureInput, signal)).toEqual({
			message: "Azure screen analysis is busy. Try again in 2 seconds.",
		});
		clock.mockReturnValue(750);
		expect(await plan(azureInput, signal, true)).toEqual({
			message: "Azure screen analysis is busy. Try again in 1 second.",
		});
		expect(fetch).toHaveBeenCalledTimes(1);
		clock.mockReturnValue(1500);
		fetch.mockResolvedValueOnce(
			new Response(null, {
				status: 429,
				headers: { "Retry-After": new Date(5000).toUTCString() },
			}),
		);
		expect((await plan(azureInput, signal)).message).toEndWith(
			"Try again in 4 seconds.",
		);
		clock.mockReturnValue(5000);
		fetch.mockResolvedValueOnce(new Response(null, { status: 429 }));
		expect((await plan(azureInput, signal)).message).toContain(
			"didn’t say when to retry",
		);
		expect(fetch).toHaveBeenCalledTimes(3);
	} finally {
		fetch.mockRestore();
		clock.mockRestore();
	}
});

test("direct Azure yields a complete first action before the rest and drops cut-off follow-ups", async () => {
	let stream!: ReadableStreamDefaultController<string>;
	const fetch = spyOn(globalThis, "fetch").mockResolvedValueOnce(
		new Response(
			new ReadableStream<string>({
				start: (controller) => (stream = controller),
			}).pipeThrough(new TextEncoderStream()),
			{ headers: { "Content-Type": "text/event-stream" } },
		),
	);
	try {
		const send = (delta: string) =>
			stream.enqueue(
				`data: ${JSON.stringify({ type: "response.output_text.delta", delta })}\n\n`,
			);
		const plan = screenPlanner({ resource: "test", key: "not-a-key" });
		const planned = plan(
			azureInput,
			new AbortController().signal,
			false,
			false,
			undefined,
			true,
		);
		send(
			'{"step":{"action":"click","routineEdit":true,"x":400,"y":300,"x2":0,"y2":0,"text":"7"}',
		);
		const first = await planned;
		expect(first.action).toEqual({
			action: "click",
			x: 500,
			y: 500,
			x2: 0,
			y2: 0,
			text: "7",
		});
		send(',"then":[{"action":"press","routineEdit":true,"text":"+"}');
		stream.close();
		expect(first.action && (await first.then)).toBeUndefined();
	} finally {
		fetch.mockRestore();
	}
});

test("completion and repeats need support from the recorded steps", async () => {
	const act = (action: string, text = "", x = 0, y = 0) =>
		parseAction({ action, text, x, y, x2: 0, y2: 0 })!;
	const nothing = "\nNothing changed in the picture.";
	const switched =
		"Open Notes\nBrought Notes forward. No control clicked. Check the new screen.";
	// Done after a switch, an ineffective step or one that never ran.
	for (const last of [
		switched,
		"click at 40% across, 20% down" + nothing,
		"Not done, the screen changed first: Press return in Safari",
	])
		expect(unsupportedStep(["Press cmd+c in Safari", last], "done")).toMatch(
			/every part of the request/,
		);
	for (const last of [
		'Type in Notes\n"Summary"\nText inserted.',
		"waited",
		"Not done again: Press cmd+b in Pages. It worked: Bold on now. Do not repeat it. Continue with the remaining steps.\nGo on with something else.",
	])
		expect(unsupportedStep([last], "done")).toBeFalsy();
	// The app is in front. Opening it again loops, even after one correction.
	const again = unsupportedStep([switched], act("open_app", "notes"));
	expect(again).toMatch(/already in front/);
	expect(
		unsupportedStep(
			[switched, "Not done, " + again],
			act("open_app", "Notes"),
			[],
			[false, true],
		),
	).toMatch(/already in front/);
	expect(unsupportedStep([switched], act("open_app", "Safari"))).toBeFalsy();
	expect(unsupportedStep([switched], act("click", "", 500, 500))).toBeFalsy();
	// Back to a step that changed nothing, with nothing changed since.
	const stuck = [
		"click at 40% across, 20% down" + nothing,
		"Press return in Safari" + nothing,
	];
	expect(unsupportedStep(stuck, act("click", "", 412, 195))).toMatch(
		/changed nothing/,
	);
	expect(unsupportedStep(stuck, act("click", "", 700, 195))).toBeFalsy();
	// The latest step stays with the controller's repeat review.
	expect(unsupportedStep(stuck, act("press", "return"))).toBeFalsy();
	expect(
		unsupportedStep(
			["Press return in Safari" + nothing, "Press tab in Safari" + nothing],
			act("press", "return"),
		),
	).toMatch(/changed nothing/);
	// A private field's text is not recorded, so a return to it still counts.
	expect(
		unsupportedStep(
			[
				"Type in Safari\nprivate text\nText inserted." + nothing,
				"Press tab in Safari" + nothing,
			],
			act("type", "pear"),
		),
	).toMatch(/changed nothing/);
	// With the value at hand, only the same one counts. It stays out of what
	// the planner is sent, and goes with its task.
	const memory = macTaskContext();
	memory.record("result", "Type in Safari\nprivate text" + nothing, "Zq7mark");
	memory.record("result", "Press tab in Safari" + nothing);
	const { entries } = memory.snapshot("now");
	const words = entries.map((entry) => entry.text!);
	const typed = entries.map((entry) => memory.typed(entry));
	expect(unsupportedStep(words, act("type", "Zq7mark"), typed)).toMatch(
		/changed nothing/,
	);
	expect(unsupportedStep(words, act("type", "Vx4mark"), typed)).toBeFalsy();
	expect(JSON.stringify(memory.snapshot("now"))).not.toContain("Zq7mark");
	memory.clear();
	expect(macTaskContext().typed(entries[0]!)).toBeUndefined();
	// A step that sent nothing is passed over for its outcome, not its words.
	const holding = macTaskContext();
	holding.record("result", stuck[0]!);
	holding.record("result", stuck[1]!);
	for (const words of ["Not typed: check the source.", "Nicht getippt."])
		holding.record("result", words, undefined, true);
	const after = holding.snapshot("now").entries;
	expect(
		unsupportedStep(
			after.map((entry) => entry.text!),
			act("click", "", 400, 200),
			[],
			after.map((entry) => holding.unsent(entry)),
		),
	).toMatch(/changed nothing/);
	holding.clear();
	// Anything that may have changed the screen allows the step again.
	for (const between of ["waited", "Press tab in Safari"])
		expect(
			unsupportedStep(
				[stuck[0]!, between, stuck[1]!],
				act("click", "", 400, 200),
			),
		).toBeFalsy();

	// One confirmation on the next picture, then the claim stands.
	const history = ["Press cmd+c in Safari", switched];
	const plan = screenPlanner({
		cloud: async () => ({
			step: { action: "done", text: "Summary saved" },
			then: Promise.resolve([]),
		}),
	});
	const signal = new AbortController().signal;
	const context = {
		task: "Copy the heading into Notes",
		history,
		width: 800,
		height: 600,
		frame: "data:image/jpeg;base64,AA==",
	};
	const answer = await plan(context, signal);
	const first = "message" in answer ? (answer.message ?? "") : "";
	expect(first).toMatch(/^invalid: Notes was only brought forward/);
	history.push("Not done, " + first.slice(9));
	expect(await plan(context, signal)).toEqual({
		message: "done: Summary saved",
	});
	// Teaching and questions are not checked against steps.
	history.pop();
	expect(await plan(context, signal, true)).toEqual({
		message: "done: Summary saved",
	});
});

// The bundled helper needs a desktop and permission to control it, so no other
// check sees it let an unreadable password field or permission button through.
test.skipIf(process.platform !== "darwin")(
	"the Mac helper verifies text and refuses unreadable or unsafe controls",
	() => {
		const dir = mkdtempSync(join(tmpdir(), "tedix-mac-check-"));
		try {
			const native = join(import.meta.dir, "../native/mac-control");
			const bin = join(dir, "check");
			const build = spawnSync(
				"xcrun",
				[
					"swiftc",
					join(native, "target.swift"),
					join(native, "insertion.swift"),
					join(native, "check/main.swift"),
					"-o",
					bin,
				],
				{ encoding: "utf8" },
			);
			expect(build.status, build.stderr).toBe(0);
			const check = (...args: string[]) =>
				spawnSync(bin, args, { encoding: "utf8" }).stdout.trim().split("\n");
			const insertion = (
				before: string,
				start: number,
				length: number,
				text: string,
				after: string,
				caret: number | "",
			) =>
				check(
					"insertion",
					before,
					String(start),
					String(length),
					text,
					after,
					String(caret),
				)[0];
			expect(insertion("done", 4, 0, " again", "done again", 10)).toBe("10");
			expect(insertion("aaa", 0, 0, "a", "aaaa", 4)).toBe("unverified");
			expect(insertion("done", 4, 0, " again", "Done again", 10)).toBe(
				"10 | done → Done",
			);
			expect(
				insertion("🙂 OLD!", 3, 3, `"go" -- 'yes'`, "🙂 “go” — ‘yes’!", 15),
			).toBe(`15 | " → “ | " → ” | -- → — | ' → ‘ | ' → ’`);
			expect(insertion("teh", 3, 0, " word", "the word", 8)).toBe(
				"8 | teh → the",
			);
			expect(insertion("", 0, 0, "recieve ", "receive ", 8)).toBe(
				"8 | recieve → receive",
			);
			for (const [after, caret] of [
				["Done. Later", 4],
				["Done agai. Later", 9],
				["Done again again. Later", 16],
				["Done. Later again", 17],
				["Done again. later", 10],
				["Gone again. Later", 10],
				["Done again. Later", 16],
				["Done again. Later", ""],
			] as const)
				expect(
					insertion("done. Later", 4, 0, " again", after, caret),
					after,
				).toBe("unverified");
			expect(insertion("teh word", 8, 0, " here", "the word here", 13)).toBe(
				"unverified",
			);
			expect(insertion(`a"`, 1, 0, "b", "ab”", 2)).toBe("unverified");
			expect(insertion("the", 0, 3, "teh", "the", 3)).toBe("unverified");
			const savedNote = join(dir, "note.txt");
			const exactAction = {
				action: "type",
				x: 0,
				y: 0,
				x2: 0,
				y2: 0,
				text: "teh ",
				exactText: true,
			} as const;
			expect(parseAction(exactAction)).toEqual(exactAction);
			for (const autocorrect of ["on", "on", "on", "off"]) {
				const result = spawnSync(
					bin,
					["exact-insertion", autocorrect, savedNote],
					{
						encoding: "utf8",
					},
				);
				expect(result.status, result.stdout + result.stderr).toBe(0);
				expect(readFileSync(savedNote, "utf8")).toBe("I saw teh ");
			}
			const unreadable = "Control changed: it could not be read";
			const field = "1.AXRole=AXTextField";

			// One message for each of the five elements, one for the window's
			// dialog state. Read one by one, these were 52.
			const [saved, messages] = check("click");
			expect(saved).toEndWith("= Save");
			expect(messages).toBe("messages=6");
			// An app without batches gets the same answers one by one.
			for (const batch of ["batch=refused", "batch=short"])
				expect(check("click", batch)[0]).toBe(saved);
			expect(check("click", "1.AXSubrole=!null")[0]).toBe(saved);
			expect(check("click", "batch=busy")).toEqual([unreadable, "messages=1"]);

			for (const lost of [
				"1.AXSubrole",
				"1.AXTitle",
				"1.AXIdentifier",
				"1.AXTopLevelUIElement",
				"3.AXSubrole",
				"5.AXSubrole",
				"5.AXModal",
			])
				expect(check("click", `${lost}=!failed`)[0], lost).toBe(unreadable);
			expect(check("click", "1.AXTitle=Allow")[0]).toBe(
				"Permission requires the person",
			);
			expect(check("click", "5.AXSubrole=AXDialog")[0]).toStartWith("dialog:");

			// Chrome first answers with what it was asked before, here the window.
			expect(check("click", "stale=5")[0]).toBe(saved);

			// A list may reuse a button for another item: its row's words count.
			const row = (text: string) =>
				check("click", "3.AXRole=AXRow", `6.AXValue=${text}`)[0];
			expect(row("First")).toEndWith("= Save");
			expect(row("First")).not.toBe(row("Second"));
			expect(row("!failed")).toBe(unreadable);

			// Keys held down with Space or Return still work the focused button.
			const pressed = (keys: string, ...control: string[]) =>
				check("press", `keys=${keys}`, ...control)[0]!;
			for (const keys of [
				"shift+space",
				"cmd+return",
				"ctrl+alt+enter",
				"option+shift+space",
				"Command+Return",
			])
				expect(pressed(keys, "1.AXTitle=Allow"), keys).toBe(
					"Permission requires the person",
				);
			// Moving on names no control, and in a field Return presses none.
			for (const keys of ["tab", "shift+tab", "cmd+s", "right"])
				expect(pressed(keys, "1.AXTitle=Allow"), keys).toEndWith("= -");
			expect(pressed("cmd+return", field, "1.AXTitle=Allow")).toEndWith("= -");
			expect(pressed("shift+space")).toEndWith("= Save");

			// A name too long to tell still counts when it changes.
			const words = "Send the report to everyone on the list. ".repeat(3);
			const named = ["1.AXTitle=!missing"];
			for (const [control, at] of [
				[["click", ...named], "1.AXDescription"],
				[["press", "keys=space", ...named], "1.AXDescription"],
				[["press", "keys=shift+return", ...named], "1.AXDescription"],
				[["type", "keys=a b", ...named], "1.AXDescription"],
				[["click", "1.AXRole=AXLink", ...named], "1.AXDescription"],
				// Only a separate label names it.
				[["click", ...named, "1.AXTitleUIElement=#6"], "6.AXValue"],
				// The click lands on something inside the button.
				[
					["click", "1.AXRole=AXImage", ...named, "2.AXRole=AXButton"],
					"2.AXDescription",
				],
			] as const) {
				const seen = (tail: string) =>
					check(...control, `${at}=${words}${tail}`)[0]!;
				expect(seen("Ann"), at).toEndWith("= -");
				expect(seen("Ann"), at).toBe(seen("Ann"));
				expect(seen("Bob"), control.join(" ")).not.toBe(seen("Ann"));
			}

			const secure = "1.AXSubrole=AXSecureTextField";
			expect(check("type", field, secure)[0]).toBe("Secure input");
			expect(check("type", field, "1.AXSubrole=!failed")[0]).toBe(unreadable);
			// After a click the helper says what a field holds, never a password.
			expect(check("said", field)[0]).toBe("“Save” says “hello” now.");
			// A shown password is a plain field: its name keeps it unread.
			for (const hidden of [
				secure,
				"1.AXSubrole=!failed",
				"1.AXTitle=Password",
				"1.AXIdentifier=api-key",
			])
				expect(check("said", field, hidden), hidden).toEqual([
					"nothing",
					"messages=1",
				]);

			// The text view of TextEdit and Notes fails to give its description,
			// and an empty note has no value. Neither hides that it is empty.
			const note = [
				"1.AXRole=AXTextArea",
				"1.AXTitle=!missing",
				"1.AXDescription=!failed",
				"1.AXValue=!missing",
				"1.AXNumberOfCharacters=0",
			];
			expect(check("said", ...note)[0]).toBe("It is empty now.");
			for (const unsure of [field, "1.AXIdentifier=api-key"])
				expect(check("said", ...note, unsure)[0], unsure).toBe("nothing");

			// Only an empty one-line field drops the space before a name: text
			// added to what a field holds keeps it.
			const empty = "1.AXValue=!empty";
			expect(check("typed", field, empty)[0]).toBe("[Lane]");
			expect(check("typed", field)[0]).toBe("[ Lane]");
			expect(check("typed", "1.AXRole=AXTextArea", empty)[0]).toBe("[ Lane]");

			const typed = (
				before: string,
				caret: number,
				text: string,
				exact = false,
			) =>
				check(
					exact ? "typed-exact" : "typed",
					"1.AXRole=AXTextArea",
					`1.AXValue=${before}`,
					`1.AXSelectedTextRange=@${caret}:0`,
					`text=${text}`,
				)[0];
			for (const before of ["First note.", "First note. "]) {
				const sent = typed(before, before.length, " done ");
				expect(before + sent?.slice(1, -1)).toBe("First note. done");
			}
			expect(
				"First note." + typed("First note.", 11, "done", true)?.slice(1, -1),
			).toBe("First note.done");
			expect(typed("First note. ", 12, " done ", true)).toBe("[ done ]");
			expect(typed("Ada", 3, " ")).toBe("[ ]");
			expect(typed("Ada ", 4, " ")).toBe("[]");
			expect(typed("Ada ", 4, " Paris ")).toBe("[Paris]");
			expect(typed("Ada end", 3, ", Paris ")).toBe("[, Paris ]");
			const typedResult = (
				before: string,
				caret: number,
				text: string,
				exact = false,
			) =>
				check(
					exact ? "typed-exact-result" : "typed-result",
					"1.AXRole=AXTextArea",
					`1.AXValue=${before}`,
					`1.AXSelectedTextRange=@${caret}:0`,
					`text=${text}`,
				)
					.slice(0, -1)
					.join("\n");
			for (const caret of [11, 12]) {
				expect(typedResult("Guest list: ", caret, " Maren Oak, Lisbon")).toBe(
					"Guest list: Maren Oak, Lisbon",
				);
			}
			const afterSeparator = typedResult("Guest list: ", 11, " ");
			expect(afterSeparator).toBe("Guest list: ");
			for (const value of ["Robin Lake", "Maren Oak, Lisbon"]) {
				expect(typedResult(afterSeparator, afterSeparator.length, value)).toBe(
					`Guest list: ${value}`,
				);
			}
			expect(typedResult("Guest list: later", 11, " Maren Oak, Lisbon")).toBe(
				"Guest list: Maren Oak, Lisbon later",
			);
			expect(typedResult("Guest list:  \nLater", 11, "Maren Oak, Lisbon")).toBe(
				"Guest list:  Maren Oak, Lisbon\nLater",
			);
			expect(typedResult("Guest list: ", 11, " Maren Oak, Lisbon", true)).toBe(
				"Guest list: Maren Oak, Lisbon ",
			);
			expect(
				check(
					"typed",
					field,
					"1.AXSelectedTextRange=!failed",
					"text=Paris ",
				)[0],
			).toBe("[Paris ]");

			expect(check("field")[0]).toBe("true");
			for (const refused of [
				secure,
				"1.AXSubrole=!failed",
				"1.AXProtectedContent=true",
				"1.AXProtectedContent=!failed",
				"batch=busy",
			])
				expect(check("field", refused)[0], refused).toBe("false");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
	120_000,
);

test("only Nightly and Local Build act without asking", async () => {
	const { controlMacApprovalFor, controlMacApproval } =
		await import("./channel");
	for (const channel of [
		"stable",
		"Local",
		"local ",
		undefined,
		"",
		"Nightly",
		"nightly ",
	])
		expect(controlMacApprovalFor(channel)).toBe("ask");
	expect(controlMacApprovalFor("nightly")).toBe("log");
	expect(controlMacApprovalFor("local")).toBe("log");
	// Run from source there is no channel: that is Stable's value.
	expect(controlMacApproval).toBe("ask");
});

test("each refusal of screen analysis has German for the API's own words", () => {
	for (const [code, [english]] of Object.entries(DENIALS))
		expect(english).toBe(
			runtimeInferenceDenialReason(code as RuntimeEntitlementDenialCode),
		);
});

test("a posted job that did not start is German, its title as written", async () => {
	const title = 'Fix "A: B", (v2.1) is done: yes?';
	const held = async (accept: Error) => {
		const place: JobPlace = {
			where: "project Website",
			agent: {
				label: "Tedi",
				reference: { type: "external_agent", id: "tedi" },
			},
			filing: { projectId: "p1" },
			job: title,
			show: () => {},
			call: async <T>(path: string) => {
				if (path === "workItems/create") return { id: "w1", version: 1 } as T;
				if (path === "workItems/listAttempts") return { data: [] } as T;
				throw path === "workItems/accept" ? accept : new Error("Reply lost");
			},
		};
		const handoff = macHandoff(
			() => place,
			() => {},
			() => ({ account: "a", organization: "o" }),
		);
		const german: string[] = [];
		for (const request of [
			{ do: "start", who: "Tedi", job: title },
			{ do: "status" },
			{ do: "stop" },
		] as const)
			german.push(inGerman((await answerHandoff(handoff, request)).text));
		return german;
	};
	const unsure = `Tedi wurde möglicherweise nicht angehalten: ${title}\nSieh auf der Work-Seite nach, bevor du noch einmal fragst.`;
	for (const [accept, line] of [
		[
			new Error("Reply lost"),
			"Erstellt, aber nicht gestartet. Öffne es, um es zu starten",
		],
		[
			new OsCallError("FORBIDDEN", "No."),
			"Erstellt. Ein Inhaber oder Admin muss es annehmen, bevor es startet",
		],
	] as const)
		expect(await held(accept)).toEqual([
			`${line}: ${title}\nIn: Projekt Website.`,
			`Tedi hat noch nicht angefangen: ${title}\n${line}`,
			unsure,
		]);
});

test("a name that reads like a job or its news stays whole", () => {
	const name = "Task is done: archive";
	const job = "Bob got the job: Bob has the job: x";
	expect(
		[
			`“${name}” needs approval.`,
			`Could not keep ${name} out of the picture. Nothing is shared.`,
			`More than one project fits “${name}”. Say its full name.`,
			`I can't find a project named “${name}”.`,
			`Tedi has the job: ${job}\nIn folder Site.`,
			`I don't know whether Tedi got the job: ${job}\nIn folder Site.\nLook on the Work page before you ask again.`,
		].map(inGerman),
	).toEqual([
		`„${name}“ braucht eine Freigabe.`,
		`${name} ließ sich nicht aus dem Bild nehmen. Es wird nichts geteilt.`,
		`Zu „${name}“ passen mehrere Projekte. Nenne den ganzen Namen.`,
		`Ich finde kein Projekt namens „${name}“.`,
		`Tedi hat den Auftrag: ${job}\nIn: Ordner Site.`,
		`Ich weiß nicht, ob Tedi den Auftrag bekommen hat: ${job}\nIn: Ordner Site.\nSieh auf der Work-Seite nach, bevor du noch einmal fragst.`,
	]);
});

test.skipIf(process.platform === "win32")(
	"a stopped controller starts no helper and hears nothing more from its watch",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "mac-late-"));
		try {
			const dir = join(root, "out", "mac-control");
			mkdirSync(dir, { recursive: true });
			writeFileSync(
				join(dir, process.arch),
				'#!/bin/sh\ncase "$1" in monitor) printf "ready\\ninput\\nmove\\n"; exec sleep 5;; esac\ntouch "$0.ran"\n',
				{ mode: 0o755 },
			);
			const input = macInput(root);
			const watch = new AbortController();
			const heard: string[] = [];
			await new Promise<void>((resolve) =>
				input.watch(watch.signal, (event) => {
					heard.push(event);
					// Stop arrives while more lines are already read.
					watch.abort();
					setTimeout(resolve, 50);
				}),
			);
			expect(heard).toEqual(["ready"]);
			await expect(input.keyboard(watch.signal)).rejects.toThrow();
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(existsSync(join(dir, process.arch + ".ran"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test("a cloud plan asks for drawings only of a caller that shows them, and passes on those after the step", async () => {
	const asked: ScreenContext[] = [];
	let late: ((drawing: ScreenDrawing) => void) | undefined;
	const plan = screenPlanner({
		cloud: async (context, _signal, draw) => {
			asked.push(context);
			late = draw;
			return {
				step: { action: "done", text: "It is in the File menu." },
				then: Promise.resolve([]),
			};
		},
	});
	const context = {
		task: "Where is Export?",
		history: [],
		width: 1600,
		height: 1000,
		frame: "data:image/jpeg;base64,AA==",
	};
	const signal = new AbortController().signal;
	const label: ScreenDrawing = {
		kind: "label",
		id: "a",
		x: 1,
		y: 2,
		text: "Here",
	};
	const plain = await plan(context, signal);
	expect(asked[0]!.drawings).toBeUndefined();
	expect(late).toBeUndefined();
	expect(plain.drawings).toBeUndefined();
	const reply = await plan({ ...context, drawings: true }, signal);
	expect(asked[1]!.drawings).toBe(true);
	const shown: ScreenDrawing[] = [];
	late!(label);
	reply.drawings!((drawing) => shown.push(drawing));
	late!({ ...label, id: "b" });
	expect(shown.map((drawing) => (drawing as { id: string }).id)).toEqual([
		"a",
		"b",
	]);
});
