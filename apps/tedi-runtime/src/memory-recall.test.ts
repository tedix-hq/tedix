/**
 * Bounded long-term memory recall for the brain-digest addendum.
 *
 * Run: `bun run src/memory-recall.test.ts`
 */

import assert from "node:assert/strict";
import type { MemorySearchResult } from "./brain/platform-client-memory";
import {
	DELEGATED_MEMORY_RECALL_BUDGET_MS,
	DELEGATED_MEMORY_RECALL_LIMIT,
	isTrivialRecallQuery,
	MEMORY_RECALL_BUDGET_MS,
	recallLongTermMemoryBlock,
} from "./memory-recall";

// ── Skip rule ────────────────────────────────────────────────────────────────
for (const trivial of ["👍", "1 3", "continue please"]) {
	assert.equal(isTrivialRecallQuery(trivial), true, `trivial: ${trivial}`);
}
assert.equal(isTrivialRecallQuery("Q3"), false);

const result: MemorySearchResult = {
	results: [
		{
			factId: "f1",
			score: 0.9,
			fact: { summary: "Acme pays net 30" },
			provenance: {
				arms: [{ arm: "lexical", rank: 1, score: 0.9 }],
				fusionScore: 1 / 61,
			},
		},
		{ factId: "f2", score: 0.8 },
	],
};

// ── Trivial message never searches ───────────────────────────────────────────
{
	let calls = 0;
	const out = await recallLongTermMemoryBlock({
		userText: "Please continue!",
		search: async () => {
			calls++;
			return result;
		},
	});
	assert.equal(calls, 0);
	assert.equal(out.outcome, "skipped_trivial");
	assert.equal(out.block, "");
}

// ── Completed recall renders the block ───────────────────────────────────────
{
	const out = await recallLongTermMemoryBlock({
		userText: "Continue with the invoice for Acme",
		search: async () => result,
	});
	assert.equal(out.outcome, "completed");
	assert.equal(out.factCount, 1);
	assert.match(out.block, /Acme pays net 30/);
	assert.match(out.block, /recalled: lexical/);
}

// ── No platform, failure ─────────────────────────────────────────────────────
{
	const unavailable = await recallLongTermMemoryBlock({
		userText: "What are Acme's payment terms?",
		search: async () => null,
	});
	assert.equal(unavailable.outcome, "unavailable");
	assert.equal(unavailable.block, "");

	const originalError = console.error;
	const originalWarn = console.warn;
	const levels: string[] = [];
	console.error = () => levels.push("error");
	console.warn = () => levels.push("warn");
	try {
		const failed = await recallLongTermMemoryBlock({
			userText: "What are Acme's payment terms?",
			search: async () => {
				throw new Error("rpc down");
			},
		});
		assert.equal(failed.outcome, "failed");
		assert.equal(failed.block, "");
		const thrownSync = await recallLongTermMemoryBlock({
			userText: "What are Acme's payment terms?",
			search: () => {
				throw new Error("sync throw");
			},
		});
		assert.equal(thrownSync.outcome, "failed");
		// The turn continues without memory, so a failed search is a warning.
		assert.deepEqual(levels, ["warn", "warn"]);
	} finally {
		console.error = originalError;
		console.warn = originalWarn;
	}
}

// ── Cap at the default budget with a 10 s fake search ────────────────────────
{
	const started = performance.now();
	const out = await recallLongTermMemoryBlock({
		userText: "What are Acme's payment terms?",
		search: () =>
			new Promise<MemorySearchResult>((resolve) => {
				const timer = setTimeout(() => resolve(result), 10_000);
				(timer as { unref?: () => void }).unref?.();
			}),
	});
	const elapsed = performance.now() - started;
	assert.equal(out.outcome, "timed_out");
	assert.equal(out.block, "");
	assert.ok(
		elapsed >= MEMORY_RECALL_BUDGET_MS - 50 && elapsed < 2_000,
		`resolved in ${elapsed}ms`,
	);
}

// ── A late rejection after the cap is swallowed, not unhandled ───────────────
{
	let rejectLate: ((error: unknown) => void) | undefined;
	let transportCap = 0;
	const originalWarn = console.warn;
	const warnings: unknown[] = [];
	console.warn = (entry) => warnings.push(entry);
	try {
		const started = performance.now();
		const out = await recallLongTermMemoryBlock({
			userText: "What are Acme's payment terms?",
			search: (_query, _limit, timeoutMs) => {
				transportCap = timeoutMs;
				return new Promise<MemorySearchResult>((_resolve, reject) => {
					rejectLate = reject;
				});
			},
			budgetMs: 10,
		});
		const elapsed = performance.now() - started;
		assert.ok(elapsed < 1_000, `resolved in ${elapsed}ms`);
		assert.equal(out.outcome, "timed_out");
		assert.equal(transportCap, 10);
		rejectLate?.(new Error("late"));
		await new Promise((resolve) => setTimeout(resolve, 10));
		// The late timeout is already the `timed_out` outcome, not a source failure.
		assert.deepEqual(warnings, []);
	} finally {
		console.warn = originalWarn;
	}
}

// ── Delegated work orders: a search slower than the chat budget still lands ──
{
	let askedLimit = 0;
	const slow = await recallLongTermMemoryBlock({
		userText: "Answer the CFO memory check",
		budgetMs: DELEGATED_MEMORY_RECALL_BUDGET_MS,
		limit: DELEGATED_MEMORY_RECALL_LIMIT,
		search: async (_query, limit) => {
			askedLimit = limit;
			await new Promise((resolve) =>
				setTimeout(resolve, MEMORY_RECALL_BUDGET_MS + 50),
			);
			return {
				results: [{ fact: { content: "Tedix GbR is a §19 small business" } }],
			} as unknown as MemorySearchResult;
		},
	});
	assert.equal(askedLimit, DELEGATED_MEMORY_RECALL_LIMIT);
	assert.equal(slow.outcome, "completed");
	assert.match(slow.block, /§19 small business/);
}
