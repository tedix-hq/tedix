import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import {
	DoSkillGuidanceStore,
	SkillGuidanceTurnGate,
	selectGuidanceSkills,
} from "./skill-guidance-store-do";

{
	const db = new Database(":memory:");
	const store = new DoSkillGuidanceStore({
		sql<T>(
			strings: TemplateStringsArray,
			...values: (string | number | boolean | null)[]
		): T[] {
			return db.query(strings.join("?")).all(...values) as T[];
		},
	});
	assert.equal(store.load(), null);
	store.save("previous guidance");
	store.save("current guidance");
	assert.equal(
		store.load()?.text,
		"current guidance",
		"saving replaces guidance",
	);
	db.close();
}

{
	const owner = "tedi-owner";
	const eligible = ["active", "proven", "crystallized"].map(
		(lifecycleState) => ({
			tediId: owner,
			lifecycleState,
		}),
	);
	const excluded = [
		...[
			"archived",
			"stale",
			"draft",
			null,
			...Object.getOwnPropertyNames(Object.prototype),
		].map((lifecycleState) => ({ tediId: owner, lifecycleState })),
		{ tediId: owner },
		{ tediId: "tedi-other", lifecycleState: "active" },
	];
	const overflow = Array.from({ length: 9 }, (_, index) => ({
		tediId: owner,
		lifecycleState: "active",
		id: `extra-${index}`,
	}));
	assert.deepEqual(
		selectGuidanceSkills([...excluded, ...eligible, ...overflow], owner),
		[...eligible, ...overflow.slice(0, 7)],
		"only owned, injectable skills count toward the ten-entry prompt cap",
	);
}

for (const cached of ["", "cached guidance"]) {
	const pending = Promise.withResolvers<string>();
	const background: Promise<unknown>[] = [];
	let builds = 0;
	const gate = new SkillGuidanceTurnGate({
		build: () => {
			builds++;
			return builds === 1 ? pending.promise : Promise.resolve("next guidance");
		},
		background: (task) => background.push(task),
	});

	if (cached) {
		const warmTurns = [gate.textForTurn(cached), gate.textForTurn(cached)];
		assert.deepEqual(
			await Promise.all(warmTurns),
			[cached, cached],
			"warm turns return cached guidance before the pending refresh settles",
		);
	}
	const coldTurns = [gate.textForTurn(""), gate.textForTurn("")];
	assert.equal(builds, 1, "overlapping turns share one warm or cold refresh");
	pending.resolve("fresh guidance");
	assert.deepEqual(await Promise.all(coldTurns), [
		"fresh guidance",
		"fresh guidance",
	]);
	await Promise.all(background);
	assert.equal(await gate.textForTurn(""), "next guidance");
}

{
	const tenMinutesMs = 10 * 60 * 1000;
	let now = 1_000;
	let catalog = "";
	const gate = new SkillGuidanceTurnGate({
		build: async () => catalog,
		background: () => assert.fail("cold turns must await their refresh"),
		now: () => now,
	});

	assert.equal(await gate.textForTurn(""), "");
	catalog = "first skill";
	now += tenMinutesMs - 1;
	assert.equal(await gate.textForTurn(""), "", "turns reuse the empty verdict");
	now++;
	assert.equal(
		await gate.textForTurn(""),
		catalog,
		"the empty verdict expires",
	);

	catalog = "";
	assert.equal(await gate.textForTurn(""), "");
	catalog = "newly recorded skill";
	gate.invalidateEmpty();
	assert.equal(
		await gate.textForTurn(""),
		catalog,
		"invalidation bypasses the TTL",
	);
}

for (const failure of ["rejected", "unavailable"]) {
	let available = false;
	const background: Promise<unknown>[] = [];
	const gate = new SkillGuidanceTurnGate({
		build: async () => {
			if (available) return "recovered guidance";
			if (failure === "rejected") throw new Error("platform down");
			return null;
		},
		background: (task) => background.push(task),
	});
	assert.equal(await gate.textForTurn("cached guidance"), "cached guidance");
	await Promise.all(background);
	assert.equal(await gate.textForTurn(""), "");
	available = true;
	assert.equal(
		await gate.textForTurn(""),
		"recovered guidance",
		"a failed refresh does not cache an empty catalog",
	);
}
