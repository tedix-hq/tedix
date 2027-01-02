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
		level?: (turn: number, applied: boolean) => string;
		screenWaitMs?: number;
	},
) {
	const sent: string[] = [];
	const shows: boolean[] = [];
	const planned: string[] = [];
	const records: ArenaRecord[] = [];
	const remembered: string[] = [];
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
			picture: async () => String(++pictures),
			glance: async (frame) => {
				const { inside, outside } = game.drawn?.(Number(frame)) ?? {
					inside: 0,
					outside: 0,
				};
				const light = new Uint8Array(100 * 100);
				light[60 * 100 + 60] = inside;
				light[0] = outside;
				return { width: 100, height: 100, light };
			},
			level: async () => game.level?.(turn, false) ?? "1",
			// An ended task only waits for the game to finish.
			finished: async () => turn >= game.turns || idle > 3,
			plan: async (_turn, frame, show) => {
				planned.push(frame);
				shows.push(show);
				return replies[turn++]!;
			},
			apply: async (action) => void sent.push(action.text),
			decode: () => ({
				pixels: new Uint8Array(100 * 100 * 4),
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
	return { result, sent, shows, planned, outcomes, records, remembered };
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
});

test("a reply is sent in its own level and not after that level ended", async () => {
	const same = await replay([act, end], { turns: 2 });
	expect(same.sent).toEqual(["Start"]);

	let reads = 0;
	const ended = await replay([act, end], {
		turns: 2,
		// The first level is over by the time the reply arrives.
		level: () => (reads++ ? "2" : "1"),
	});
	expect(ended.sent).toEqual([]);
	expect(ended.outcomes[0]).toBe("not-sent:level-ended");
	const between = await replay([act, end], { turns: 2, level: () => "" });
	expect(between.sent).toEqual([]);
});

test("a queued follow-up runs in its level and is dropped in the next", async () => {
	const first: ArenaReply = {
		action: click,
		then: Promise.resolve([
			{ action: { ...click, text: "Next" }, routineEdit: true },
		]),
	};
	const queued = await replay([first, end, end], { turns: 2 });
	// The second turn used the queue: the next reply was asked for one turn later.
	expect(queued.sent.slice(0, 2)).toEqual(["Start", "Next"]);

	const next = await replay([first, end], {
		turns: 2,
		level: (turn) => String(turn),
	});
	expect(next.sent).not.toContain("Next");
	expect(next.records).toContainEqual({
		type: "followUps",
		turn: 1,
		actions: [{ ...click, text: "Next" }],
	});
});
