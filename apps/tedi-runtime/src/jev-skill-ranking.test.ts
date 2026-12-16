import assert from "node:assert/strict";
import { selectRetrievedSkills } from "@tedix/context-core/skill-retrieval";
import { selectSkillsWithJev } from "./jev-skill-ranking";
const skills = Array.from({ length: 7 }, (_, i) => ({
	id: `skill-${i}`,
	title: "Accounting invoice review",
	lifecycleState: i === 6 ? "draft" : "active",
}));
const base = {
	skills,
	query: "Accounting invoice review",
	options: { topK: 2 },
	runId: "run",
};
let calls = 0;
const ordered = await selectSkillsWithJev({
	...base,
	rank: async ({ skillIds }) => {
		calls++;
		assert(!skillIds.includes("skill-6"));
		return {
			skillIds: [...skillIds].reverse(),
			executionAttempts: [],
			usagePersistence: "not_dispatched",
		};
	},
});
assert.equal(calls, 1);
assert.deepEqual(
	ordered.map((m) => m.skill.id),
	["skill-5", "skill-4"],
);
for (const skillIds of [["foreign"], Array(6).fill("skill-0"), null]) {
	const result = await selectSkillsWithJev({
		...base,
		rank: async () => ({
			skillIds,
			executionAttempts: [],
			usagePersistence: "not_dispatched",
		}),
	});
	assert.deepEqual(
		result.map((m) => m.skill.id),
		["skill-0", "skill-1"],
	);
}
let captured = false;
const fallback = await selectSkillsWithJev({
	...base,
	rank: async () => ({
		skillIds: null,
		executionAttempts: [],
		usagePersistence: "failed",
	}),
	onExecutionAttempts: async (receipt) => {
		captured = receipt.usagePersistence === "failed";
	},
});
assert(captured);
assert.equal(fallback.length, 2);
const warnings: unknown[][] = [];
const originalWarn = console.warn;
console.warn = (...values: unknown[]) => {
	warnings.push(values);
};
try {
	const failed = await selectSkillsWithJev({
		...base,
		rank: async () => {
			throw new Error("provider-token-sensitive", {
				cause: new TypeError("private-query-sensitive"),
			});
		},
	});
	assert.deepEqual(
		failed.map((m) => m.skill.id),
		["skill-0", "skill-1"],
	);
} finally {
	console.warn = originalWarn;
}
const withoutElapsed = (rows: unknown[][]) =>
	rows.map(([row]) => {
		const { elapsedMs, ...rest } = row as { elapsedMs: unknown };
		assert.equal(typeof elapsedMs, "number");
		return [rest];
	});
assert.deepEqual(withoutElapsed(warnings), [
	[
		{
			event: "jev.skill_ranking_failed",
			reason: "unknown",
			exception: { type: "Error", cause: { type: "TypeError" } },
		},
	],
]);
assert(!JSON.stringify(warnings).includes("provider-token-sensitive"));
assert(!JSON.stringify(warnings).includes("private-query-sensitive"));

const counted: unknown[][] = [];
console.warn = (...values: unknown[]) => {
	counted.push(values);
};
try {
	await selectSkillsWithJev({
		...base,
		rank: async () => ({
			skillIds: ["foreign"],
			executionAttempts: [],
			usagePersistence: "not_dispatched",
		}),
	});
	await selectSkillsWithJev({
		...base,
		rank: async () => {
			throw new Error(
				"RPC cognitiveRuntime/rankSkills timed out after 10000ms",
				{
					cause: new Error("RPC cognitiveRuntime/rankSkills timed out"),
				},
			);
		},
	});
} finally {
	console.warn = originalWarn;
}
assert.deepEqual(withoutElapsed(counted), [
	[
		{
			event: "jev.skill_ranking_invalid",
			reason: "invalid_id_list",
			returned: 1,
			expected: 6,
		},
	],
	[
		{
			event: "jev.skill_ranking_failed",
			reason: "timeout",
			exception: { type: "Error", cause: { type: "Error" } },
		},
	],
]);

const hung: unknown[][] = [];
console.warn = (...values: unknown[]) => {
	hung.push(values);
};
try {
	let rankSignal: AbortSignal | undefined;
	const hungStartedAt = Date.now();
	const timedOut = await selectSkillsWithJev({
		...base,
		deadlineMs: 50,
		rank: (_input, signal) => {
			rankSignal = signal;
			return new Promise(() => {});
		},
	});
	assert(Date.now() - hungStartedAt < 1000);
	assert.equal(rankSignal?.aborted, true);
	assert.deepEqual(
		timedOut.map((m) => m.skill.id),
		["skill-0", "skill-1"],
	);
} finally {
	console.warn = originalWarn;
}
assert.equal(
	(hung[0]?.[0] as { reason: string } | undefined)?.reason,
	"timeout",
);

const stalled: unknown[][] = [];
console.warn = (...values: unknown[]) => {
	stalled.push(values);
};
try {
	await selectSkillsWithJev({
		...base,
		deadlineMs: 20,
		rank: () => {
			const until = Date.now() + 700;
			while (Date.now() < until);
			return new Promise(() => {});
		},
	});
} finally {
	console.warn = originalWarn;
}
assert.equal(
	(stalled[0]?.[0] as { reason: string } | undefined)?.reason,
	"isolate_stalled",
);

let refusedCalls = 0;
const refused = {
	...base,
	refusalKey: "tedi-refused",
	rank: async () => {
		refusedCalls++;
		return {
			skillIds: null,
			executionAttempts: [],
			usagePersistence: "not_dispatched" as const,
			unavailable: "billing_refused" as const,
		};
	},
};
await selectSkillsWithJev(refused);
const skipped = await selectSkillsWithJev(refused);
assert.equal(refusedCalls, 1);
assert.deepEqual(
	skipped.map((m) => m.skill.id),
	["skill-0", "skill-1"],
);

let unrankableCalls = 0;
const unrankable = async () => {
	unrankableCalls++;
	throw new Error("rank must not be called");
};
// Requests outside RankSkillsInputSchema would get a 400; keep the baseline.
assert.deepEqual(
	await selectSkillsWithJev({ ...base, query: "Invoi", rank: unrankable }),
	selectRetrievedSkills(skills, "Invoi", base.options),
);
const longRun = await selectSkillsWithJev({
	...base,
	runId: "r".repeat(301),
	rank: unrankable,
});
assert.deepEqual(
	longRun.map((m) => m.skill.id),
	["skill-0", "skill-1"],
);
assert.equal(unrankableCalls, 0);
