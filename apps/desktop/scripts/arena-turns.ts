// One Arena game's turns: look, plan, then send, wait or only show, as Control
// Mac does. Everything that touches the game is passed in, so fixed replies and
// fixed pictures can drive it offline.
import { setTimeout as sleep } from "node:timers/promises";
import {
	actionPlaces,
	describeAction,
	type parseAction,
} from "../src/mac-control";
import {
	proposalPictureState,
	type Glance,
	type Place,
	type PlaceState,
} from "../src/mac-picture";
import {
	arrived,
	followUps,
	nextInSequence,
	sameTargets,
	type Sequence,
	type SequenceStep,
} from "../src/mac-sequence";
import { waitForStep } from "../src/mac-show";
import { SCREEN_WAIT_MS, waitForRegion } from "../src/mac-watch";

/** Raise when a change here makes scores differ for the same replies. */
export const ARENA_HARNESS = 3;

/** What the app does that this replay does not. Written into every export. */
export const ARENA_UNMATCHED = [
	"A done or blocked reply ends the app's task. Here Arena ends the game.",
	"A second invalid reply ends the app's task, and so does turn 24. Neither does here.",
	"The app follows the middle of a waited region or shown target as it moves. Nothing is tracked here.",
	"A wait here has no window focus, and compares scaled JPEG screenshots, not video frames.",
	"Nobody does a shown step. The next look waits for the game to change the screen by itself.",
	"The screen check before an input compares JPEG screenshots of the whole page, not video frames. A hold or drag already running finishes.",
	"The app also checks the window, focus and accessible control after planning. None of that is checked here.",
	"Every step is approved. Without review cards the app instead ends the task when the screen moves near the target.",
	"The app holds back a repeated or circling step, and delivers timed follow-ups. Neither happens here.",
	"Replies the planner handles itself (recall, note, completion check) appear only in replies.jsonl, with Azure.",
];

type Action = NonNullable<ReturnType<typeof parseAction>>;
type Area = { x: number; y: number; width: number; height: number };
export type ArenaReply = {
	action?: Action;
	message?: string;
	region?: Area;
	show?: boolean;
	routineEdit?: boolean;
	then?: Promise<SequenceStep[] | undefined>;
};

/** One line of turns.jsonl. No pictures, heard words, prompts or credentials. */
export type ArenaRecord =
	| {
			type: "turn";
			turn: number;
			atMs: number;
			level: string;
			queued: boolean;
			planMs: number;
			reply: {
				action?: Action;
				message?: string;
				region?: Area;
				show?: true;
			};
			outcome:
				| "sent"
				| "not-sent:screen-changed"
				| "not-sent:target-changed"
				| "not-sent:game-ended"
				| "shown"
				| "no-action"
				| `wait:${"changed" | "time" | "screen" | "focus" | "stopped"}`;
			sentAtMs?: number;
			waitMs?: number;
	  }
	| { type: "followUps"; turn: number; actions: Action[] };

export type ArenaGame = {
	scope: {
		taskId: string;
		revision: number;
		pid: number;
		window: number;
		width: number;
		height: number;
	};
	/** A JPEG data URL of the game. */
	picture: () => Promise<string>;
	/** The same picture small and grey, this many points wide. */
	glance: (frame: string, points: number) => Promise<Glance>;
	/** The app's check around the points an input touches. */
	guard: (planned: string, now: string, places: Place[]) => Promise<PlaceState>;
	/** The level readout for the export. Nothing is decided by it. */
	level: () => Promise<string>;
	/** The game is over and its result can be downloaded. */
	finished: () => Promise<boolean>;
	plan: (
		turn: number,
		frame: string,
		show: boolean,
		sequence: { audioNote: string },
	) => Promise<ArenaReply>;
	apply: (action: Action) => Promise<void>;
	decode: Parameters<typeof sameTargets>[3];
	heard: () => string;
	/** Throws what invalidates the whole run. */
	check: () => void;
	/** `line` is what the baseline's action list gets, if anything. */
	remember: (text: string, line?: string) => void;
	observe: (frame: string) => void;
	record: (record: ArenaRecord) => void;
	limitMs?: number;
	/** Replaced by tests. */
	screenWaitMs?: number;
	now?: () => number;
	pause?: (ms: number) => Promise<void>;
};

export async function playTurns(game: ArenaGame, start: number) {
	const now = game.now ?? Date.now;
	const pause = game.pause ?? ((ms: number) => sleep(ms));
	const limit = start + (game.limitMs ?? 15 * 60_000);
	const planSteps: { turn: number; ms: number }[] = [];
	let pending: Sequence | undefined;
	let previousFrame = "";
	let previousAudio = "";
	let inputs = 0,
		reused = 0,
		earlyDone = 0,
		invalidResponses = 0,
		waits = 0,
		shownSteps = 0,
		notSent = 0,
		turn = 0;
	/** Once the planner says the person does the steps, it stays so. */
	let show = false;
	let guide = "";
	let repeats = 0;
	/** The picture that ended a wait is the one planned on next. */
	let woke: { frame: string; level: string } | undefined;
	let ended: "wait-timeout" | "wait-screen" | "screen-changing" | undefined;
	/** Replies in a row that the screen had already left behind. */
	let stale = 0;

	const alive = () => {
		game.check();
		if (now() > limit) throw Error("No result within fifteen minutes");
	};
	const look = async () => {
		const level = await game.level();
		return { level, frame: await game.picture() };
	};

	/** Something that happened, for the memory and the baseline's list. */
	const note = (text: string, line = text) =>
		game.remember(text, now() - start + "ms: " + line);

	/** The app's check that the screen still shows what was planned on. */
	const stillShows = async (frame: string) => {
		const planned = game.decode(frame);
		const pixels = async () =>
			game.decode(await game.picture()).pixels as unknown as Uint8ClampedArray;
		const before = planned.pixels as unknown as Uint8ClampedArray;
		const latest = await pixels();
		const later: Uint8ClampedArray[] = [];
		let state = proposalPictureState(planned.width, before, latest);
		// A cursor blinks about twice a second: look for that long.
		while (state === "unsettled" && later.length < 5) {
			await pause(150);
			later.push(await pixels());
			state = proposalPictureState(planned.width, before, latest, ...later);
		}
		return state === "same";
	};
	/** Like the app after a second stale reply: wait until the view holds. */
	const settle = async () => {
		const view = async () => {
			const { pixels, width } = game.decode(await game.picture());
			return { width, data: pixels as unknown as Uint8ClampedArray };
		};
		const until = now() + 6000;
		for (let last = await view(); now() < until;) {
			await pause(250);
			const next = await view();
			await pause(250);
			alive();
			const after = await view();
			if (
				proposalPictureState(after.width, last.data, next.data, after.data) ===
				"same"
			)
				break;
			last = after;
		}
	};
	/** Why the app would not send this planned step, if it would not. */
	const held = async (frame: string, action: Action) => {
		if (!(await stillShows(frame))) return "screen" as const;
		stale = 0;
		const places = actionPlaces(action);
		const seen = await game.picture();
		const place = await game.guard(frame, seen, places);
		if (place === "changed") return "target" as const;
		// The app asks the person here, then looks once more.
		if (
			place === "moving" &&
			(await game.guard(seen, await game.picture(), places)) !== "same"
		)
			return "target" as const;
	};

	while (!(await game.finished())) {
		alive();
		// The app ended its task here: no more looks and no more input.
		if (ended) {
			await pause(500);
			continue;
		}
		turn++;
		const waiting = pending && (await arrived(pending));
		game.check();
		const { frame, level } = woke ?? (await look());
		woke = undefined;
		const t = now();
		const heard = game.heard();

		pending = undefined;
		const candidate =
			waiting && nextInSequence(waiting, { ...game.scope, time: t, turn });
		const queued =
			candidate &&
			waiting &&
			heard === previousAudio &&
			frame !== previousFrame &&
			sameTargets(candidate.action, waiting.frame, frame, game.decode)
				? candidate
				: undefined;

		const audioNote =
			"Screen at " +
			(t - start) +
			"ms." +
			(heard ? " Recent game audio:" + heard.slice(-800) : "");
		if (heard !== previousAudio && heard) game.remember(audioNote);
		const step: ArenaReply =
			queued ??
			(await game
				.plan(turn, frame, show, { audioNote })
				.catch((error: unknown) => {
					// A malformed answer costs the time spent on it. Never replay a
					// stale frame or infer an action from an incomplete response.
					if (!(error instanceof SyntaxError)) throw error;
					invalidResponses++;
					return { message: "invalid: incomplete JSON" };
				}));
		game.observe(frame);
		const planMs = now() - t;
		if (!queued) planSteps.push({ turn, ms: planMs });
		show ||= !!step.show;
		const planned = turn;
		// Recorded whether or not anything of this reply is sent.
		void step.then?.then(
			(items) => {
				if (items?.length)
					game.record({
						type: "followUps",
						turn: planned,
						actions: items.map((item) => item.action),
					});
			},
			() => {},
		);

		const record = {
			type: "turn" as const,
			turn,
			atMs: t - start,
			level,
			queued: !!queued,
			planMs,
			reply: {
				...(step.action && { action: step.action }),
				...(step.message !== undefined && { message: step.message }),
				...(step.region && { region: step.region }),
				...(step.show && { show: true as const }),
			},
		};
		if (await game.finished()) {
			game.record({ ...record, outcome: "not-sent:game-ended" });
			break;
		}

		if (!step.action && step.region) {
			waits++;
			const began = now();
			const baseline = await game.glance(frame, 480);
			const over = new AbortController();
			let seen: Awaited<ReturnType<typeof look>> & { glance: Glance };
			const end = await waitForRegion(baseline, step.region, {
				// The app asks about focus before each sample. Take the sample then.
				focused: async () => {
					alive();
					if (await game.finished()) over.abort();
					else {
						const next = await look();
						seen = { ...next, glance: await game.glance(next.frame, 480) };
					}
					return true;
				},
				sample: () => ({ frame: seen, glance: seen.glance }),
				signal: over.signal,
				deadline: Date.now() + (game.screenWaitMs ?? SCREEN_WAIT_MS),
			});
			game.record({
				...record,
				outcome: `wait:${end.type}`,
				waitMs: now() - began,
			});
			if (end.type === "changed") {
				woke = end.frame;
				note("waited");
			} else if (end.type === "time") ended = "wait-timeout";
			else if (end.type === "screen") ended = "wait-screen";
			continue;
		}

		if (step.action && show) {
			// Only shown. The person would do it, so no input leaves the replay.
			shownSteps++;
			const { action } = step;
			const said =
				action.text &&
				["click", "move", "right_click", "double_click"].includes(action.action)
					? action.text
					: describeAction(action, "Arena");
			if (said === guide) repeats++;
			else {
				guide = said;
				repeats = 0;
				note(
					"Showed the person this step: " +
						said +
						"\nCheck in the picture whether it is done. If not, return it again with the same text.",
				);
			}
			const began = now();
			const over = new AbortController();
			let latest = await game.glance(frame, 256);
			await waitForStep({
				before: latest,
				glance: () => latest,
				acted: () => undefined,
				ignore: [],
				atLeast: Math.min(1000 * 2 ** repeats, 30_000),
				signal: over.signal,
				now,
				wait: async (ms) => {
					await pause(ms);
					alive();
					if (await game.finished()) over.abort();
					else latest = await game.glance((await look()).frame, 256);
				},
			});
			game.record({ ...record, outcome: "shown", waitMs: now() - began });
			continue;
		}

		if (step.action) {
			// As in the app, never act on a picture that is gone.
			const why = await held(frame, step.action);
			if (why) {
				notSent++;
				game.record({ ...record, outcome: `not-sent:${why}-changed` });
				note(
					"Not done, the screen changed first: " +
						describeAction(step.action, "Arena"),
				);
				if (why === "screen") {
					if (stale >= 4) ended = "screen-changing";
					else if (stale++) await settle();
				}
				continue;
			}
			const sentAtMs = now() - start;
			await game.apply(step.action);
			game.record({ ...record, outcome: "sent", sentAtMs });
			inputs++;
			if (queued) reused++;
			previousAudio = heard;
			previousFrame = frame;
			const action = step.action;
			const steps = queued && waiting ? waiting.steps.slice(1) : [];
			const tail = step.then?.then(
				(items) => followUps(action, items ?? []),
				() => [],
			);
			if (steps.length || tail)
				pending = {
					...game.scope,
					ticket: String(inputs),
					turn,
					steps,
					tail,
					frame: queued && waiting ? waiting.frame : frame,
					sent: {
						pid: game.scope.pid,
						window: game.scope.window,
						at: now(),
						action,
						said: "",
					},
				};
			const at = now() - start + "ms: ";
			const input = JSON.stringify(action);
			game.remember(at + "Sent " + input, at + input);
		} else {
			// Arena, not the planner, determines the end of a timed round.
			const message = step.message ?? "";
			if (message.startsWith("done:")) earlyDone++;
			game.record({ ...record, outcome: "no-action" });
			note(message);
			await pause(200);
		}
	}
	return {
		planSteps,
		inputs,
		reused,
		earlyDone,
		invalidResponses,
		waits,
		shownSteps,
		notSent,
		ended: ended ?? null,
	};
}
