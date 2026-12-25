import assert from "node:assert/strict";
import { refreshTurnMemory, renderTurnMemory } from "./turn-memory";
import { parseObserverResult } from "@tedix/context-core/observer";
import { observationFreshness } from "@tedix/context-core/memory-freshness";

const workId = "11111111-1111-4111-8111-111111111111";
const references = Array.from(
	{ length: 100 },
	(_, index) => `11111111-1111-4111-8111-${index.toString().padStart(12, "0")}`,
);
references.push(workId);
const batches: string[][] = [];
const batched = await refreshTurnMemory({
	userText: "continue",
	remembered: references.join(" "),
	refresh: async (batch) => {
		assert.ok(batch.length <= 100, "TurnMemoryInputSchema request limit");
		batches.push(batch);
		return {
			checkedAt: `2026-10-17T10:00:0${batches.length}Z`,
			preferences: [
				{ id: "preference", content: "Mira prefers short updates." },
			],
			tasks: [
				{
					id: workId,
					kind: "work",
					title: "Sample report",
					state: batches.length === 1 ? "accepted" : "cancelled",
					deadline: null,
				},
			],
			unresolvedReferences: batch,
			truncated: batches.length === 1,
		};
	},
});
assert.deepEqual(
	batches.flat(),
	references,
	"no remembered reference is dropped",
);
assert.equal(batches.length, 2);
const snapshot = JSON.parse(
	batched.slice(batched.indexOf("{"), batched.lastIndexOf("}") + 1),
);
assert.equal(snapshot.checkedAt, "2026-10-17T10:00:02Z");
assert.deepEqual(snapshot.preferences, [
	{ id: "preference", content: "Mira prefers short updates." },
]);
assert.equal(snapshot.tasks.length, 1, "shared owned tasks stay deduplicated");
assert.equal(
	snapshot.tasks[0].state,
	"cancelled",
	"newer canonical state wins",
);
assert.deepEqual(snapshot.unresolvedReferences, references.slice(0, -1));
assert.equal(snapshot.truncated, true, "earlier truncation remains visible");

let batchReads = 0;
const failedBatch = await refreshTurnMemory({
	userText: "continue",
	remembered: `Old approval is pending. ${references.join(" ")}`,
	refresh: async (batch) => {
		if (++batchReads === 2) throw new Error("later batch offline");
		return {
			checkedAt: "2026-10-17T10:00:01Z",
			preferences: [],
			tasks: [],
			unresolvedReferences: batch,
			truncated: false,
		};
	},
});
assert.equal(batchReads, 2);
assert.ok(failedBatch.includes("Do not act on or chase remembered tasks"));
assert.ok(!failedBatch.includes("2026-10-17T10:00:01Z"), "no partial snapshot");
assert.ok(!failedBatch.includes("Old approval is pending"));

const observations = parseObserverResult(
	JSON.stringify({
		observations: [
			{
				date: "2026-10-17",
				time: "10:00",
				type: "preference",
				priority: "high",
				content: "Mira prefers short updates.",
				details: [],
			},
			{
				date: "2026-10-17",
				time: "10:00",
				type: "technical",
				priority: "high",
				content: `Work ${workId} is accepted`,
				details: [],
				verifyBeforeUse: false,
			},
		],
	}),
).observations;
assert.equal(observations[0]!.verifyBeforeUse, false);
assert.equal(observations[1]!.verifyBeforeUse, true);
assert.deepEqual(observationFreshness(observations[1]!).sourceRefs, [workId]);

const { reflect } = await import("./brain/reflector");
const preference = observations[0]!;
const longObservation = {
	...observations[1]!,
	content: `Work ${workId} is accepted. `.repeat(50),
};
const reflectedResult = await reflect({
	observations: [preference, longObservation],
	model: "fictional-model",
	serialize: JSON.stringify,
	llm: {
		chat: async () => ({
			content: JSON.stringify({
				observations: [
					{
						...longObservation,
						content: `Work ${workId} is completed`,
						verifyBeforeUse: false,
					},
				],
			}),
		}),
	},
});
assert.ok(
	reflectedResult.observations.some(
		(observation) => observation.content === preference.content,
	),
	"reflector retains preference verbatim even when model drops it",
);
assert.equal(
	reflectedResult.observations.find(
		(observation) => observation.content === `Work ${workId} is completed`,
	)?.verifyBeforeUse,
	true,
);
const mislabeledState = parseObserverResult(
	JSON.stringify({
		observations: [
			{ ...observations[1], type: "preference", verifyBeforeUse: false },
		],
	}),
).observations[0];
assert.equal(
	mislabeledState?.verifyBeforeUse,
	true,
	"a concrete Work reference cannot become a durable preference by relabeling it",
);

// A person's chat follow-up reuses the previous turn's recall and one capped
// task-state read instead of searching and reading again.
{
	const { personChatMemoryAddendum, PERSON_CHAT_REFERENCE_CAP } =
		await import("./person-chat-recall");
	const stored = new Map<string, unknown>();
	const calls = { search: 0, taskState: [] as string[][] };
	const host = {
		ctx: {
			storage: {
				kv: {
					get: (key: string) => stored.get(key),
					put: (key: string, value: unknown) => void stored.set(key, value),
				},
			},
		},
		brainDigest: null,
		async ensureBrainDigestLoaded() {},
		messagesForSession: () => [{ text: references.join(" ") }],
		getPlatformClient: async () => ({
			memorySearch: async () => {
				calls.search++;
				return { results: [{ fact: { content: "Remembered fact" } }] };
			},
			getTurnMemory: async (batch: string[]) => {
				calls.taskState.push(batch);
				if (calls.taskState.length > 1) throw new Error("task read offline");
				return {
					checkedAt: "2026-10-17T10:00:00Z",
					preferences: [],
					tasks: [
						{
							id: workId,
							kind: "work",
							title: "Review the sample report",
							state: "completed",
							deadline: null,
						},
					],
					unresolvedReferences: [],
					truncated: false,
				};
			},
		}),
	};
	const turn = (userText: string) =>
		personChatMemoryAddendum.call(host as never, {
			userText,
			sessionKey: "home:os:conversation",
		});
	const first = await turn("What is the status of the sample report?");
	assert.ok(first.includes("Remembered fact"));
	assert.ok(first.includes('"title":"Review the sample report"'));
	assert.equal(calls.taskState[0]?.length, PERSON_CHAT_REFERENCE_CAP);
	assert.equal(await turn("And who owns it?"), first);
	assert.deepEqual([calls.search, calls.taskState.length], [1, 1]);

	const followUp = await turn(`And what about Work ${workId}?`);
	assert.deepEqual(calls.taskState.slice(1), [[workId]]);
	assert.equal(calls.search, 1);
	assert.equal(
		followUp,
		first,
		"a failed live read preserves rendered task state",
	);
}

{
	const state = {
		checkedAt: "2026-10-17T10:00:00Z",
		preferences: references.map((id) => ({
			id,
			content: "General guidance ".repeat(30),
		})),
		tasks: references.map((id) => ({
			id,
			kind: "work" as const,
			title: "Background",
			state: "cancelled",
			deadline: null,
		})),
		unresolvedReferences: [],
		truncated: false,
	};
	state.preferences.push({
		id: "specific",
		content: "Use kilograms for parcels",
	});
	const rendered = renderTurnMemory(state, `Check parcels for ${workId}`);
	assert.ok(rendered.length < 11000);
	assert.ok(rendered.includes(workId));
	assert.ok(rendered.includes("Use kilograms for parcels"));
	assert.ok(rendered.includes('"truncated":true'));
	assert.equal(state.tasks.length, references.length);
}
