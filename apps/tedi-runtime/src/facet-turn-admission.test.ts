import assert from "node:assert/strict";
import {
	FacetTurnAdmission,
	MEMORY_TURN_PATIENCE_MS,
	turnRetryDelaySeconds,
} from "./facet-turn-admission";

assert.throws(() => new FacetTurnAdmission(0), /Invalid/);
const admission = new FacetTurnAdmission(1);
let release!: () => void;
let entered = 0;
const original = admission.run("same-run", async () => {
	entered++;
	await new Promise<void>((resolve) => {
		release = resolve;
	});
	throw new Error("failed original");
});
const failed = assert.rejects(original, /failed original/);
assert.equal(
	(
		await admission.run("same-run", async () => {
			entered++;
			return { stopReason: "unexpected" };
		})
	).stopReason,
	"turn_deferred",
);
assert.equal(
	(
		await admission.run("other-run", async () => {
			entered++;
			return { stopReason: "unexpected" };
		})
	).stopReason,
	"turn_deferred",
);
assert.equal(
	entered,
	1,
	"neither duplicate nor independent denial can enter the turn",
);
release();
await failed;
assert.equal(
	await admission.run("after-failure", async () => "ran later"),
	"ran later",
);
const delays = Array.from({ length: 100 }, (_, i) =>
	turnRetryDelaySeconds(`run-${i}`),
);
assert.ok(delays.every((delay) => delay >= 15 && delay <= 30));
assert.ok(
	new Set(delays).size > 8,
	"burst retries are spread across time slots",
);
// A person's chat turn goes before a waiting scheduled turn when a slot frees.
{
	let nowMs = 0;
	const gate = new FacetTurnAdmission(1, () => nowMs);
	let finish!: () => void;
	const holder = gate.run(
		"scheduled-1",
		() => new Promise<void>((resolve) => (finish = resolve)),
	);
	assert.equal(
		(
			(await gate.run("person", async () => "ran", { person: true })) as {
				stopReason?: string;
			}
		).stopReason,
		"turn_deferred",
	);
	finish();
	await holder;
	assert.equal(
		(
			(await gate.run("scheduled-2", async () => "ran")) as {
				stopReason?: string;
			}
		).stopReason,
		"turn_deferred",
		"the freed slot is kept for the waiting person",
	);
	assert.equal(
		await gate.run("person", async () => "ran", { person: true }),
		"ran",
	);
	assert.equal(await gate.run("scheduled-2", async () => "ran"), "ran");
	// A person's turn that stopped asking does not hold the slot back for good.
	const again = gate.run(
		"scheduled-3",
		() => new Promise<void>((resolve) => (finish = resolve)),
	);
	await gate.run("gone", async () => "ran", { person: true });
	finish();
	await again;
	nowMs += 60_000;
	assert.equal(await gate.run("scheduled-4", async () => "ran"), "ran");
}
// Long background turns leave a slot free for a person's turn.
{
	const gate = new FacetTurnAdmission(2);
	let finish!: () => void;
	const holder = gate.run(
		"observer-1",
		() => new Promise<void>((resolve) => (finish = resolve)),
	);
	assert.equal(
		(
			(await gate.run("observer-2", async () => "ran")) as {
				stopReason?: string;
			}
		).stopReason,
		"turn_deferred",
		"a second background turn cannot take the last slot",
	);
	assert.equal(
		await gate.run("home-delegation", async () => "ran", { person: true }),
		"ran",
	);
	finish();
	await holder;
}
// A member's own request takes the overflow slot, whatever else is running.
{
	const gate = new FacetTurnAdmission(2);
	const finish: Array<() => void> = [];
	const hold = (id: string, options?: { person?: boolean; direct?: boolean }) =>
		gate.run(
			id,
			() => new Promise<void>((resolve) => finish.push(resolve)),
			options,
		);
	const stop = async (
		id: string,
		options: { person?: boolean; direct?: boolean },
	) =>
		(
			(await gate.run(id, async () => "ran", options)) as {
				stopReason?: string;
			}
		).stopReason;
	const held = [hold("scheduled"), hold("delegation", { person: true })];
	assert.equal(await stop("delegation-2", { person: true }), "turn_deferred");
	held.push(hold("member", { direct: true }));
	assert.equal(finish.length, 3, "the member's turn started at once");
	assert.equal(
		await stop("member-2", { direct: true }),
		"turn_deferred",
		"the overflow is one slot",
	);
	for (const release of finish) release();
	await Promise.all(held);
}

// A memory run holds nobody up, waits for a quiet moment, and is never lost.
{
	let nowMs = 0;
	const gate = new FacetTurnAdmission(2, () => nowMs);
	const finish: Array<() => void> = [];
	const hold = (id: string, options?: Parameters<typeof gate.run>[2]) =>
		gate.run(
			id,
			() => new Promise<void>((resolve) => finish.push(resolve)),
			options,
		);
	const held = [
		hold("memory-1", { memory: true }),
		hold("schedule"),
		hold("task", { person: true }),
		hold("chat", { direct: true }),
	];
	assert.equal(finish.length, 4, "all start beside the memory run");
	finish[0]!();
	await held[0];
	finish[1]!();
	await held[1];
	const ask = async () =>
		gate.run("memory-2", async () => "ran", { memory: true });
	assert.notEqual(await ask(), "ran", "it waits while another turn runs");
	nowMs += MEMORY_TURN_PATIENCE_MS;
	assert.notEqual(await ask(), "ran", "it never adds to a full tedi");
	finish[3]!();
	await held[3];
	assert.equal(await ask(), "ran", "a busy tedi still gets to it");
	finish[2]!();
	await held[2];
}
