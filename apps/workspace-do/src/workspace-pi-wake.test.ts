import { describe, expect, test } from "bun:test";
import { PI_WAKE_RETRY_MS } from "./workspace-pi-alarm";
import { createFacetWake } from "./workspace-pi-wake";

/** The workspace's stored wake, with saves that finish when the test says so. */
function fixture() {
	const saves: (number | null)[] = [];
	const work: Promise<unknown>[] = [];
	const runs: (() => void)[] = [];
	let hold: Promise<void> | undefined;
	const wake = createFacetWake({
		save: async (due) => {
			await hold;
			saves.push(due);
		},
		run: () => new Promise<void>((done) => runs.push(done)),
		background: (promise) => work.push(promise),
	});
	return {
		wake,
		saves,
		runs,
		holdSaves(until: Promise<void>) {
			hold = until;
		},
		settle: () => new Promise((resolve) => setTimeout(resolve, 5)),
	};
}

describe("a chat's next wake", () => {
	test("work due now runs at once on the wake the workspace already holds", async () => {
		const { wake, saves, runs, settle } = fixture();
		await wake.covered(Date.now() + PI_WAKE_RETRY_MS);
		await wake.set(Date.now());
		await settle();
		expect(runs).toHaveLength(1);
		expect(saves).toEqual([]);
	});

	test("work due now with no stored wake stores a retry first", async () => {
		const { wake, saves, runs, settle } = fixture();
		const before = Date.now();
		await wake.set(before);
		expect(saves).toHaveLength(1);
		expect(saves[0]!).toBeGreaterThanOrEqual(before + PI_WAKE_RETRY_MS);
		await settle();
		expect(runs).toHaveLength(1);
	});

	test("a request during a run is not lost", async () => {
		const { wake, runs, settle } = fixture();
		await wake.covered(Date.now() + PI_WAKE_RETRY_MS);
		await wake.set(Date.now());
		await settle();
		await wake.set(Date.now());
		await settle();
		expect(runs).toHaveLength(1);
		runs[0]!();
		await settle();
		expect(runs).toHaveLength(2);
	});

	test("a run's short fallback is not stored, and its last request is", async () => {
		const { wake, saves, runs, settle } = fixture();
		const fired = wake.fired();
		await wake.set(Date.now() + 5_000);
		await wake.set(Date.now() + 60_000);
		runs[0]!();
		await fired;
		expect(saves).toEqual([]);

		const again = wake.fired();
		const soon = Date.now() + 1_000;
		await wake.set(soon);
		await settle();
		expect(saves).toEqual([]);
		runs[1]!();
		await again;
		expect(saves).toEqual([soon]);
	});

	test("a removal still under way does not leave the next turn without a wake", async () => {
		const { wake, saves, holdSaves, settle } = fixture();
		await wake.covered(Date.now() + PI_WAKE_RETRY_MS);
		let answer!: () => void;
		holdSaves(new Promise((resolve) => (answer = resolve)));
		await wake.set(null);
		// The next turn stores its wake, then the older removal lands.
		const covered = wake.covered(Date.now() + PI_WAKE_RETRY_MS);
		answer();
		await covered;
		await wake.set(Date.now());
		await settle();
		expect(saves[0]).toBeNull();
		expect(saves[1]).toBeGreaterThan(Date.now());
	});

	test("an earlier wake is stored, and a fired one with nothing left is removed", async () => {
		const { wake, saves, runs, settle } = fixture();
		await wake.covered(Date.now() + PI_WAKE_RETRY_MS);
		const soon = Date.now() + 1_000;
		await wake.set(soon);
		expect(saves).toEqual([soon]);
		await wake.set(soon + 60_000);
		expect(saves).toEqual([soon]);
		await wake.set(null);
		await settle();
		const fired = wake.fired();
		runs[0]!();
		await fired;
		expect(saves).toEqual([soon, null, null]);
	});
});
