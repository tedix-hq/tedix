// One Arena game's turns: look, plan, then send, wait or only show, as Control
// Mac does. Everything that touches the game is passed in, so fixed replies and
// fixed pictures can drive it offline.
import { setTimeout as sleep } from "node:timers/promises";
import { describeAction, type parseAction } from "../src/mac-control";
import type { Glance } from "../src/mac-picture";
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
export const ARENA_HARNESS = 2;

/** What the app does that this replay does not. Written into every export. */
export const ARENA_UNMATCHED = [
	"A done or blocked reply ends the app's task. Here Arena ends the game.",
	"A second invalid reply ends the app's task, and so does turn 24. Neither does here.",
	"The app follows the middle of a waited region or shown target as it moves. Nothing is tracked here.",
	"A wait here has no window focus, and compares scaled JPEG screenshots, not video frames.",
	"Nobody does a shown step. The next look waits for the game to change the screen by itself.",
	"Level end is checked just before an input starts. A hold or drag already running finishes.",
	"The app checks the target again before review, and delivers timed follow-ups. Neither happens here.",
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
	then?: Promise<SequenceStep[]>;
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
				| "not-sent:level-ended"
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
	/** The same picture small and grey, as the app compares it. */
	glance: (frame: string) => Promise<Glance>;
	/** Changes when a level ends. Empty between levels. */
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
	let pending: (Sequence & { level: string }) | undefined;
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
	let ended: "wait-timeout" | "wait-screen" | undefined;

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

	while (!(await game.finished())) {
		alive();
		// The app ended its task here: no more looks and no more input.
		if (ended) {
			await pause(500);
			continue;
		}
		turn++;
		const waiting = pending && {
			...(await arrived(pending)),
			level: pending.level,
		};
		game.check();
		const { frame, level } = woke ?? (await look());
		woke = undefined;
		const t = now();
		const heard = game.heard();

		pending = undefined;
		const candidate =
			waiting &&
			waiting.level === level &&
			nextInSequence(waiting, { ...game.scope, time: t, turn });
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
				if (items.length)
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
			const baseline = await game.glance(frame);
			const over = new AbortController();
			let seen: Awaited<ReturnType<typeof look>> & { glance: Glance };
			const end = await waitForRegion(baseline, step.region, {
				// The app asks about focus before each sample. Take the sample then.
				focused: async () => {
					alive();
					if (await game.finished()) over.abort();
					else {
						const next = await look();
						seen = { ...next, glance: await game.glance(next.frame) };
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
			let latest = await game.glance(frame);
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
					else latest = await game.glance((await look()).frame);
				},
			});
			game.record({ ...record, outcome: "shown", waitMs: now() - began });
			continue;
		}

		if (step.action) {
			// A reply for a level that has ended must not act on the next one.
			if (!level || (await game.level()) !== level) {
				notSent++;
				game.record({ ...record, outcome: "not-sent:level-ended" });
				note("Not done, the screen changed first.");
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
			const tail = step.then?.then((items) => followUps(action, items));
			if (steps.length || tail)
				pending = {
					...game.scope,
					level,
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
