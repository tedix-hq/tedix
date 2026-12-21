import assert from "node:assert/strict";
import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import { ArtifactContributionReceipts } from "./artifact-contribution-receipts";

function memoryStorage(failPut: () => boolean = () => false) {
	const rows = new Map<string, unknown>();
	const storage = {
		get: async (key: string) => rows.get(key),
		put: async (key: string, value: unknown) => {
			if (failPut()) throw new Error("storage unavailable");
			rows.set(key, value);
		},
		delete: async (key: string) => rows.delete(key),
	} as unknown as DurableObjectStorage;
	return { rows, storage };
}

function contribution(event: TediRuntimeEvent) {
	return event.payload?.artifactContributionReceipt as {
		completeness: string;
		observations: unknown[];
	};
}

const base = {
	id: "e",
	tediId: "t",
	conversationId: "c",
	runId: "r",
	sequence: 1,
	runtime: { backend: "cloudflare-agents" as const },
	createdAt: new Date().toISOString(),
};
const receipt = {
	innerCallId: "exec:0",
	receipt: {
		version: 1 as const,
		kind: "docs_file_observation" as const,
		receiptId: "00000000-0000-4000-8000-000000000001",
		provider: { appSlug: "docs" as const, toolName: "get_docs_file" as const },
		resource: {
			organizationSlug: "org",
			siteId: "00000000-0000-4000-8000-000000000002",
			path: "a.md",
		},
		evidence: {
			contentSha256: "a".repeat(64),
			byteLength: 1,
			observedGitRevision: "b".repeat(40),
		},
		observedAt: new Date().toISOString(),
	},
};
const started: TediRuntimeEvent = {
	...base,
	id: "start",
	kind: "tool.started",
	payload: {},
};
const read = (
	id: string,
	readObservations: unknown,
	kind: "tool.completed" | "tool.failed" = "tool.completed",
): TediRuntimeEvent => ({ ...base, id, kind, payload: { readObservations } });
const produce = (id: string): TediRuntimeEvent => ({
	...base,
	id,
	kind: "tool.completed",
	payload: { producedArtifactIds: [id] },
});

// A failed tool's read still counts toward what a later artifact drew from.
const main = memoryStorage();
const ledger = new ArtifactContributionReceipts(main.storage);
await ledger.decorate(started);
await ledger.decorate(read("failed-read", [receipt], "tool.failed"));
const produced = contribution(await ledger.decorate(produce("p")));
assert.equal(produced.completeness, "observed_prefix");
assert.equal(produced.observations.length, 1);

// Concurrent reads on one run are serialized; neither observation is lost.
const second = structuredClone(receipt);
second.receipt.receiptId = "00000000-0000-4000-8000-000000000003";
await Promise.all([
	ledger.decorate(read("c1", [receipt])),
	ledger.decorate(read("c2", [second], "tool.failed")),
]);
assert.equal(
	contribution(await ledger.decorate(produce("c3"))).observations.length,
	2,
);

// Malformed observations downgrade the claim instead of being dropped silently.
await ledger.decorate(read("bad", "forged", "tool.failed"));
assert.equal(
	contribution(await ledger.decorate(produce("after-bad"))).completeness,
	"unavailable",
);

// Releasing a finished run deletes its stored row, even after a downgrade.
await ledger.release("r");
assert.equal(main.rows.size, 0);

// A read whose write failed must not be reported as a complete prefix.
let failPut = true;
const flaky = new ArtifactContributionReceipts(
	memoryStorage(() => failPut).storage,
);
await flaky.decorate(read("lost-read", [receipt], "tool.failed"));
failPut = false;
assert.equal(
	contribution(await flaky.decorate(produce("after-lost"))).completeness,
	"unavailable",
);

// A new instance keeps the stored prefix but cannot vouch for it.
const restart = memoryStorage();
const beforeRestart = new ArtifactContributionReceipts(restart.storage);
await beforeRestart.decorate(started);
await beforeRestart.decorate(read("before-restart", [receipt]));
const inherited = contribution(
	await new ArtifactContributionReceipts(restart.storage).decorate(
		produce("after-restart"),
	),
);
assert.equal(inherited.completeness, "unavailable");
assert.equal(inherited.observations.length, 1);

// A completion seen without its run's start cannot claim a complete prefix.
assert.equal(
	contribution(
		await new ArtifactContributionReceipts(memoryStorage().storage).decorate(
			produce("without-start"),
		),
	).completeness,
	"unavailable",
);

// Storage failures are logged, never thrown into the turn.
const originalWarn = console.warn;
console.warn = () => {};
try {
	const failing = new ArtifactContributionReceipts({
		get: async () => undefined,
		put: async () => {
			throw new TypeError("storage unavailable");
		},
		delete: async () => {
			throw new TypeError("storage unavailable");
		},
	} as unknown as DurableObjectStorage);
	await failing.decorate(started);
	await failing.release("r");
} finally {
	console.warn = originalWarn;
}
