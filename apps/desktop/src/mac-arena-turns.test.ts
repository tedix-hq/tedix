import { expect, test } from "bun:test";
import {
	playTurns,
	type ArenaRecord,
	type ArenaReply,
} from "../scripts/arena-turns";
import { parseAction } from "./mac-control";

// Fixed replies and fixed pictures: a frame is the number of things drawn.
const click = parseAction({
	action: "click",
	text: "Start",
	x: 100,
	y: 100,
	x2: 0,
	y2: 0,
})!;
const region = { x: 500, y: 500, width: 200, height: 200 };

async function replay(
	replies: ArenaReply[],
	game: {
		/** The game is over after this many replies. */
		turns: number;
		/** What is drawn inside and outside the region, by picture number. */
		drawn?: (picture: number) => { inside: number; outside: number };
		/** Drawn over the whole screen, by replies asked for so far. */
		screen?: (turn: number) => number;
		/** What the app's check around the target says. */
		target?: () => "same" | "changed";
		screenWaitMs?: number;
	},
) {
	const sent: string[] = [];
	const shows: boolean[] = [];
	const planned: string[] = [];
	const records: ArenaRecord[] = [];
	const remembered: string[] = [];
	const widths: number[] = [];
	/** What the screen showed when each picture was taken. */
	const screens = new Map<string, number>();
	let time = 0,
		pictures = 0,
		turn = 0,
		idle = 0;
	const result = await playTurns(
		{
			scope: {
				taskId: "game",
				revision: 0,
				pid: 1,
				window: 1,
				width: 100,
				height: 100,
			},
			picture: async () => {
				const frame = String(++pictures);
				screens.set(frame, game.screen?.(turn) ?? 0);
				return frame;
			},
			glance: async (frame, points) => {
				widths.push(points);
				const { inside, outside } = game.drawn?.(Number(frame)) ?? {
					inside: 0,
					outside: 0,
				};
				const light = new Uint8Array(100 * 100);
				light[60 * 100 + 60] = inside;
				light[0] = outside;
				return { width: 100, height: 100, light };
			},
			level: async () => "1",
			guard: async () => game.target?.() ?? "same",
			// An ended task only waits for the game to finish.
			finished: async () => turn >= game.turns || idle > 3,
			plan: async (_turn, frame, show) => {
				planned.push(frame);
				shows.push(show);
				return replies[turn++]!;
			},
			apply: async (action) => void sent.push(action.text),
			decode: (frame) => ({
				pixels: new Uint8Array(100 * 100 * 4).fill(screens.get(frame)!),
				width: 100,
				height: 100,
			}),
			heard: () => "",
			check: () => {},
			remember: (text) => void remembered.push(text),
			observe: () => {},
			record: (record) => void records.push(record),
			screenWaitMs: game.screenWaitMs,
			now: () => time,
			pause: async (ms) => {
				time += ms;
				if (ms === 500) idle++;
			},
		},
		0,
	);
	const outcomes = records.flatMap((r) =>
		r.type === "turn" ? [r.outcome] : [],
	);
	return {
		result,
		sent,
		shows,
		planned,
		outcomes,
		records,
		remembered,
		widths,
	};
}

const act: ArenaReply = { action: click };
const wait: ArenaReply = { message: "wait: the bar", region };
const end: ArenaReply = { message: "done: over" };

test("a wait region holds the next look until something changes inside it", async () => {
	const seen = await replay([wait, end], {
		turns: 2,
		// Movement elsewhere does not wake it; the third sample does.
		drawn: (n) => ({ outside: n * 50, inside: n >= 4 ? 200 : 0 }),
	});
	expect(seen.planned).toEqual(["1", "4"]);
	expect(seen.sent).toEqual([]);
	expect(seen.outcomes).toEqual(["wait:changed", "not-sent:game-ended"]);
	expect(seen.remembered).toContain("waited");
	expect(new Set(seen.widths)).toEqual(new Set([480]));
});

test("a wait that times out ends the task, as in the app", async () => {
	const seen = await replay([wait, act], { turns: 2, screenWaitMs: 300 });
	expect(seen.planned).toHaveLength(1);
	expect(seen.sent).toEqual([]);
	expect(seen.result.ended).toBe("wait-timeout");
});

test("show-only sends no input, now or later in that task", async () => {
	const seen = await replay([{ action: click, show: true }, act, end], {
		turns: 3,
		// A game keeps drawing, so each shown step is looked at again.
		drawn: (n) => ({ inside: (n * 40) % 240, outside: (n * 40) % 240 }),
	});
	expect(seen.sent).toEqual([]);
	expect(seen.shows).toEqual([false, true, true]);
	expect(seen.outcomes.slice(0, 2)).toEqual(["shown", "shown"]);
	// The app compares a shown step smaller than a waited region.
	expect(new Set(seen.widths)).toEqual(new Set([256]));
});

test("a reply is sent on the screen it was planned on and not after it", async () => {
	// A screen between two levels is a screen like any other.
	const same = await replay([act, end], { turns: 2 });
	expect(same.sent).toEqual(["Start"]);

	// The screen is another one by the time the reply arrives.
	const moved = await replay([act, end], {
		turns: 2,
		screen: (turn) => (turn ? 200 : 0),
	});
	expect(moved.sent).toEqual([]);
	expect(moved.outcomes[0]).toBe("not-sent:screen-changed");

	const other = await replay([act, end], {
		turns: 2,
		target: () => "changed",
	});
	expect(other.sent).toEqual([]);
	expect(other.outcomes[0]).toBe("not-sent:target-changed");
});

test("a screen that keeps changing ends the task, as in the app", async () => {
	// Another screen by the time each reply arrives, and it stays that way.
	const seen = await replay([act, act, act, act, act, act], {
		turns: 6,
		screen: (turn) => turn * 40,
	});
	expect(seen.planned).toHaveLength(5);
	expect(seen.sent).toEqual([]);
	expect(seen.result.ended).toBe("screen-changing");
});

const nextClick = { ...click, text: "Next" };
const withFollowUp: ArenaReply = {
	action: click,
	then: Promise.resolve([{ action: nextClick, routineEdit: true }]),
};

test("an incomplete tail does not prevent replanning or recording the next sequence", async () => {
	const seen = await replay(
		[{ action: click, then: Promise.resolve(undefined) }, withFollowUp, end],
		{ turns: 3 },
	);
	expect(seen.sent).toEqual(["Start", "Start", "Next"]);
	expect(seen.result.reused).toBe(1);
	expect(seen.outcomes).toEqual([
		"sent",
		"sent",
		"sent",
		"not-sent:game-ended",
	]);
	expect(seen.records.filter((record) => record.type === "followUps")).toEqual([
		{ type: "followUps", turn: 2, actions: [nextClick] },
	]);
});

test("a stale reply records its follow-up without queueing any input", async () => {
	const seen = await replay([withFollowUp, end], {
		turns: 2,
		screen: (turn) => (turn ? 200 : 0),
	});
	expect(seen.sent).toEqual([]);
	expect(seen.outcomes).toEqual([
		"not-sent:screen-changed",
		"not-sent:game-ended",
	]);
	expect(seen.records).toContainEqual({
		type: "followUps",
		turn: 1,
		actions: [nextClick],
	});
});

test("a queued follow-up is dropped when its target changes", async () => {
	let guards = 0;
	const seen = await replay([withFollowUp, end], {
		turns: 2,
		target: () => (guards++ === 0 ? "same" : "changed"),
	});
	expect(seen.sent).toEqual(["Start"]);
	expect(seen.records).toContainEqual(
		expect.objectContaining({
			type: "turn",
			turn: 2,
			queued: true,
			outcome: "not-sent:target-changed",
		}),
	);
});
