import { expect, jest, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { macTakeover } from "./mac-takeover";

test("moving the pointer during the check does not cancel a pressed Continue, a click does", async () => {
	const pause = macTakeover(() => {});
	pause.input(false);
	expect(
		await pause.resume(true, async () => {
			pause.input(true);
			return true;
		}),
	).toBe(true);
	pause.input(false);
	expect(
		await pause.resume(true, async () => {
			pause.input(false);
			return true;
		}),
	).toBe(false);
	pause.clear();
});

test("Stop during a pressed Continue wins, whether the check passes or fails", async () => {
	for (const safe of [true, false]) {
		const told: string[] = [];
		const pause = macTakeover((reason) => told.push(reason));
		pause.input(false);
		expect(
			await pause.resume(true, async () => {
				pause.clear();
				return safe;
			}),
		).toBe(false);
		// A failed check after Stop must not latch a new pause.
		expect(pause.active()).toBe(false);
		expect(told).toEqual(["manual"]);
	}
});

test("one of two pressed Continues resumes", async () => {
	const pause = macTakeover(() => {});
	pause.input(false);
	const check = async () => true;
	expect(
		await Promise.all([pause.resume(true, check), pause.resume(true, check)]),
	).toEqual([true, false]);
});

test("movement resumes only once still, a click or key waits for Continue, and Stop drops the timers", async () => {
	jest.useFakeTimers();
	try {
		const told: string[] = [];
		const pause = macTakeover((reason) => told.push(reason));
		const check = async () => true;
		pause.input(true);
		expect(await pause.resume(false, check)).toBe(false);
		jest.advanceTimersByTime(650);
		pause.input(false);
		expect(await pause.resume(false, check)).toBe(false);
		jest.advanceTimersByTime(650);
		expect(told).toEqual(["move", "quiet", "manual"]);
		pause.clear();
		pause.input(true);
		pause.clear();
		told.length = 0;
		jest.advanceTimersByTime(60_000);
		expect(told).toEqual([]);
	} finally {
		jest.useRealTimers();
	}
});

test.skipIf(process.platform !== "darwin")(
	"the Mac helper stops sending on Stop or the person's input and lets go of what it holds",
	() => {
		const dir = mkdtempSync(join(tmpdir(), "tedix-input-check-"));
		try {
			const native = join(import.meta.dir, "../native/mac-control");
			const bin = join(dir, "input");
			const build = spawnSync(
				"xcrun",
				[
					"swiftc",
					join(native, "input.swift"),
					join(native, "target.swift"),
					join(native, "insertion.swift"),
					join(native, "check/input/main.swift"),
					"-o",
					bin,
				],
				{ encoding: "utf8" },
			);
			expect(build.status, build.stderr).toBe(0);
			const run = (action: string, by = "none", after = 0) => {
				const [result, sent = ""] = spawnSync(
					bin,
					[action, by, String(after)],
					{ encoding: "utf8" },
				).stdout.split("\n");
				return { result, sent: sent ? sent.split(" ") : [] };
			};
			const stopped = (sent: string[]) => ({ result: "Interrupted", sent });
			const actions = [
				"move",
				"click",
				"double_click",
				"shift_click",
				"drag",
				"scroll",
				"type",
				"press",
				"hold_mouse",
				"hold_keys",
			];
			// Before the first event, nothing at all goes out.
			for (const by of ["stop", "click", "move", "key", "scroll"])
				for (const action of actions)
					expect([action, by, run(action, by)]).toEqual([
						action,
						by,
						stopped([]),
					]);
			// Between the pointer arriving and the button going down.
			expect(run("click", "move", 1)).toEqual(stopped(["moved"]));
			expect(run("click", "click", 2)).toEqual({
				result: "done",
				sent: ["moved", "mouseDown", "mouseUp@10"],
			});
			expect(run("double_click", "key", 3).sent).toEqual([
				"moved",
				"mouseDown",
				"mouseUp@10",
			]);
			// A drag lets go where the pointer is, not at its destination.
			for (const after of [2, 5, 18])
				expect(run("drag", "stop", after).sent.at(-1)).toBe("mouseUp@7");
			expect(run("hold_mouse", "click", 2)).toEqual(
				stopped(["moved", "mouseDown", "mouseUp@7"]),
			);
			// Held keys come up, last first, and no further key goes down.
			expect(run("shift_click", "stop", 1)).toEqual(
				stopped(["down:56", "up:56"]),
			);
			expect(run("press", "key", 1)).toEqual(stopped(["down:55", "up:55"]));
			expect(run("hold_keys", "move", 2)).toEqual(
				stopped(["down:56", "down:0", "up:0", "up:56"]),
			);
			expect(run("type", "key", 1)).toEqual(stopped(["down:0", "up:0"]));
			// Tedix's own events do not count as the person's.
			for (const action of actions)
				expect([action, run(action, "own", 1).result]).toEqual([
					action,
					"done",
				]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
	120_000,
);
