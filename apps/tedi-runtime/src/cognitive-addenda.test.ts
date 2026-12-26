import assert from "node:assert/strict";
import {
	type CognitiveAddendaSources,
	type CognitiveCompositionReport,
	composeCognitiveAddenda,
	isHomeWorkOrderTurn,
	memoryRecallQuery,
} from "./cognitive-addenda";

const sources: CognitiveAddendaSources = {
	directives: async () => "Cite the source.",
	brainDigest: async () => "Demand rose during the heatwave.",
	skillGuidance: async () => "Use price-watch.",
	retrievedSkills: async () => "Compare weekly prices.",
};
const ignoreReport = () => {};

// A blind judge must not read its own beliefs; synthesis needs only its input.
for (const sessionKey of [
	"evidence:judge:run-1:claim-1,claim-2",
	"workflow:synth:grounding-review:run-1",
]) {
	let reads = 0;
	const read = async () => {
		reads++;
		return "Private context";
	};
	const addenda = await composeCognitiveAddenda({
		sessionKey,
		sources: {
			directives: read,
			brainDigest: read,
			skillGuidance: read,
			retrievedSkills: read,
		},
		onComposition: ignoreReport,
	});
	assert.equal(addenda, "", sessionKey);
	assert.equal(reads, 0, `${sessionKey} must not read and discard context`);
}

// Independent reads overlap, but retrieval needs guidance to warm its corpus.
// Resolve the sources out of order to verify the order shown to the model.
{
	const directives = Promise.withResolvers<string>();
	const memory = Promise.withResolvers<string>();
	const guidance = Promise.withResolvers<string>();
	const started = new Set<string>();
	let report: CognitiveCompositionReport | undefined;
	const composed = composeCognitiveAddenda({
		sessionKey: "chat:evidence:judge:discussion",
		sources: {
			directives: () => {
				started.add("directives");
				return directives.promise;
			},
			brainDigest: () => {
				started.add("memory");
				return memory.promise;
			},
			skillGuidance: () => {
				started.add("guidance");
				return guidance.promise;
			},
			retrievedSkills: async () => {
				started.add("retrieval");
				return "PRIVATE_TEXT retrieved skill";
			},
		},
		onComposition: (value) => {
			report = value;
		},
	});
	assert.deepEqual(started, new Set(["directives", "memory", "guidance"]));
	guidance.resolve("PRIVATE_TEXT guidance");
	await new Promise<void>((resolve) => queueMicrotask(resolve));
	assert.ok(
		started.has("retrieval"),
		"retrieval starts while other reads wait",
	);
	memory.resolve("PRIVATE_TEXT memory");
	directives.resolve("PRIVATE_TEXT directive");
	assert.equal(
		await composed,
		"PRIVATE_TEXT directive\n\nPRIVATE_TEXT memory\n\nPRIVATE_TEXT guidance\n\nPRIVATE_TEXT retrieved skill",
	);
	assert.ok(
		report,
		"composition reports its shape without exposing prompt text",
	);
	assert.doesNotMatch(JSON.stringify(report), /PRIVATE_TEXT/);
}

// A person-picked tedi gets a normal chat; only Home work orders omit directives.
{
	const delegationWorkOrder = { id: "wo-1" };
	assert.equal(
		isHomeWorkOrderTurn({ delegationWorkOrder, pickedByPerson: true }),
		false,
	);
	assert.equal(isHomeWorkOrderTurn({ delegationWorkOrder: "wo-1" }), false);
	let directiveReads = 0;
	const addenda = await composeCognitiveAddenda({
		sessionKey: undefined,
		homeWorkOrder: isHomeWorkOrderTurn({ delegationWorkOrder }),
		sources: {
			...sources,
			directives: async () => {
				directiveReads++;
				return "A preference that could redirect the task.";
			},
		},
		onComposition: ignoreReport,
	});
	assert.equal(directiveReads, 0);
	assert.equal(
		addenda,
		"Demand rose during the heatwave.\n\nUse price-watch.\n\nCompare weekly prices.",
	);
}

// Search for the source request only when Home supplied an unambiguous envelope.
{
	const request = "1. Which clients were billed?\n2. Which invoices are open?";
	const envelope = `[HOME DELEGATION WORK ORDER test-run]
Objective: answer from memory
Source request:
${request}
[END HOME DELEGATION WORK ORDER]

Complete the task described in this work order now.`;
	assert.equal(memoryRecallQuery(envelope, true), request);
	assert.equal(memoryRecallQuery(envelope, false), envelope);
	const ambiguous = envelope.replace(
		request,
		`${request}\nSource request:\nAnother request`,
	);
	assert.equal(memoryRecallQuery(ambiguous, true), ambiguous);
}

// A failed guidance read still allows retrieval. Empty, failed and withheld
// blocks are distinguishable in telemetry even though none reach the prompt.
{
	let report: CognitiveCompositionReport | undefined;
	const addenda = await composeCognitiveAddenda({
		sessionKey: "chat:work-order",
		homeWorkOrder: true,
		sources: {
			...sources,
			brainDigest: async () => "",
			skillGuidance: async () => {
				throw new Error("source unavailable");
			},
		},
		onError: () => {},
		onComposition: (value) => {
			report = value;
		},
	});
	assert.equal(addenda, "Compare weekly prices.");
	assert.deepEqual(
		Object.fromEntries(
			report?.blocks.map(({ name, status }) => [name, status]) ?? [],
		),
		{
			directives: "withheld",
			brainDigest: "empty",
			skillGuidance: "failed",
			retrievedSkills: "included",
		},
	);
}

// Source notifications carry their own records and must stay compact even for
// a tedi with a large memory digest. Interaction wakes also need receipt guidance.
{
	let memoryReads = 0;
	const notificationSources: CognitiveAddendaSources = {
		...sources,
		brainDigest: async () => {
			memoryReads++;
			return "Unrelated remembered task ".repeat(6_000);
		},
	};
	for (const [sessionKey, needsReceipt] of [
		["commitments:worker", true],
		["interaction-review:answer", true],
		["continuity:project:one", false],
		["agent:main:repository-observer:push", false],
		["core-memory-reflection:worker", false],
	] as const) {
		const text = await composeCognitiveAddenda({
			sessionKey,
			sources: notificationSources,
			onComposition: ignoreReport,
		});
		assert.equal(memoryReads, 0, `${sessionKey} must not read memory`);
		assert.deepEqual(
			text.split("\n\n").slice(0, 3),
			["Cite the source.", "Use price-watch.", "Compare weekly prices."],
			sessionKey,
		);
		assert.ok(text.length < 1_500, `${sessionKey} addenda must stay compact`);
		if (needsReceipt) {
			assert.match(
				text,
				/review_work_interaction\(action: continued,[^)]*\bresponseId:[^)]*\bevidenceId:[^)]*tool\.completed/,
				sessionKey,
			);
		}
	}
}
