import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { parseCapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";
import { validateWorkflowSource } from "@tedix/db/queries/cognitive/workflow-source-validation";
import workflow from "../examples/research-judge/scripts/workflow";

const threads = Array.from({ length: 4 }, (_, i) => ({
	id: `thread-${i}`,
	excerpt: `Question: compare prices. Thread ${i} asks about price comparison.`,
}));
const ack =
	"Tedi run run-lost was dispatched but acknowledgement is unknown. Read its status or retry with the same client_request_id.";

function readBatch(request) {
	return JSON.parse(request.text.split("\n").at(-1));
}

function reply(batch) {
	return {
		assistant: {
			content: JSON.stringify(
				batch.map((t) => ({ id: t.id, score: 7, reason: "Relevant question" })),
			),
		},
	};
}
function harness(dispatch) {
	const calls = [];
	let waits = 0;
	const step = {
		do: async (_name, options, action) => (action ?? options)(),
		sleep: async () => {
			waits++;
		},
	};
	const env = {
		MCP: {
			tedi: {
				run_tedi_turn: async (request) => {
					calls.push(request);
					return dispatch(request, calls.length, waits);
				},
			},
		},
	};
	const run = (input = threads) =>
		workflow.run({ payload: { threads: input } }, step, env);
	return { calls, run };
}

test("partial, duplicate, foreign and malformed verdicts recover only missing thread IDs", async () => {
	const h = harness(async (request, ordinal) => {
		if (ordinal === 1)
			return {
				assistant: {
					content: JSON.stringify([
						{ id: "thread-1", score: 7, reason: "Relevant" },
						{ id: "thread-0", score: 7, reason: "Duplicate" },
						{ id: "thread-0", score: 7, reason: "Duplicate" },
						{ id: "thread-2", score: 99, reason: "Invalid score" },
						{ id: "foreign", score: 7, reason: "Not opened" },
					]),
				},
			};
		return reply(readBatch(request));
	});
	const input = threads.slice(0, 3);
	const result = await h.run(input);
	expect(result.judged).toBe(input.length);
	expect(result.verdicts.map((verdict) => verdict.id)).toEqual(
		input.map((thread) => thread.id),
	);
	expect(
		h.calls.slice(1).flatMap((request) => readBatch(request).map((t) => t.id)),
	).toEqual(["thread-0", "thread-2"]);
	expect(new Set(h.calls.map((r) => r.client_request_id)).size).toBe(
		h.calls.length,
	);
});

test("pending turns wait before observing the same request", async () => {
	const h = harness(async (r, n, waits) => {
		if (n === 1)
			return {
				ok: true,
				pending: true,
				run_id: "run-1",
				session_key: r.session_key,
				assistant: null,
			};
		expect(waits).toBeGreaterThan(0);
		return {
			...reply(readBatch(r)),
			run_id: "run-1",
			session_key: r.session_key,
		};
	});
	await h.run(threads.slice(0, 2));
	expect(h.calls).toHaveLength(2);
	expect(h.calls[0]).toEqual(h.calls[1]);
});

test("an unavailable singleton names missing IDs and still attempts later batches", async () => {
	const h = harness(async (r) => {
		const batch = readBatch(r);
		if (batch.some((t) => t.id === "thread-1")) throw new Error(ack);
		return reply(batch);
	});
	await expect(h.run()).rejects.toThrow(
		'JUDGE_INCOMPLETE: unjudged thread IDs ["thread-1"]',
	);
	expect(readBatch(h.calls.at(-1))).toEqual([threads[3]]);
});

test("authorization failures propagate without splitting", async () => {
	const h = harness(async () => {
		throw new Error("FORBIDDEN");
	});
	await expect(h.run()).rejects.toThrow("FORBIDDEN");
	expect(h.calls).toHaveLength(1);
});

test("pending receipts cannot change run identity", async () => {
	const h = harness(async (r, n) => ({
		ok: true,
		pending: true,
		run_id: `run-${n}`,
		session_key: r.session_key,
		assistant: null,
	}));
	await expect(h.run([threads[0]])).rejects.toThrow(
		"JUDGE_PENDING_IDENTITY_INVALID",
	);
});

test("a permanently pending turn stops within the observation budget", async () => {
	const h = harness(async (r, n) => {
		if (n > 13) throw new Error("Exceeded pending observation budget");
		return {
			ok: true,
			pending: true,
			run_id: "run-1",
			session_key: r.session_key,
			assistant: null,
		};
	});
	await expect(h.run([threads[0]])).rejects.toThrow(
		'JUDGE_INCOMPLETE: unjudged thread IDs ["thread-0"]',
	);
});

test("input bounds reject duplicate IDs and exclude unrelated fields from prompts", async () => {
	const h = harness(async (r) => reply(readBatch(r)));
	await expect(h.run([threads[0], threads[0]])).rejects.toThrow(
		"unique thread IDs",
	);
	expect(h.calls).toHaveLength(0);
	await h.run([{ ...threads[0], extra: "private unrelated data" }]);
	expect(h.calls[0].text).not.toContain("private unrelated data");
});

test("the example source passes validation with its declared capabilities", async () => {
	const base = new URL("../examples/research-judge/", import.meta.url);
	const content = await readFile(new URL("SKILL.md", base), "utf8");
	const source = await readFile(new URL("scripts/workflow.ts", base), "utf8");
	expect(
		validateWorkflowSource(
			source,
			"scripts/workflow.ts",
			parseCapabilityManifest(content),
		),
	).toEqual([]);
});
