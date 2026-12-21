/**
 * Trace-bundle writer regression: the assembled file set, the R2 key layout, and
 * the load-bearing guarantee that redaction is APPLIED on write (a secret in the
 * evidence must not reach R2 in the clear). Redaction internals are covered by
 * `@tedix/context-core` trace-safety.test.ts; this guards the wiring.
 * Run: `bun run src/trace-bundle-writer.test.ts`.
 */
import assert from "node:assert/strict";
import { TEDIX_REDACTED } from "@tedix/context-core/trace-safety";
import {
	assembleTraceBundleFiles,
	type TraceBundleEvidence,
	writeTraceBundle,
} from "./trace-bundle-writer";

const baseEvidence: TraceBundleEvidence = {
	tediId: "tedi_cto",
	orgId: "org_tedix",
	conversationId: "cto:agent:main:main",
	runId: "tedi_cto:chat:msg-123",
	harnessVersionId: "hv_01",
	runtimeKind: "agent",
	systemPrompt: "You are CTO.",
	userText: "hello",
	assistantText: "hi there",
	outcome: "success",
	createdAt: "2026-05-31T00:00:00.000Z",
};

// ── base bundle: only the always-present files, with manifest provenance ─────
{
	const files = assembleTraceBundleFiles(baseEvidence);
	assert.deepEqual(files.map((f) => f.name).sort(), [
		"context.md",
		"manifest.json",
		"outcome.json",
		"output.md",
		"prompt.json",
	]);
	const manifest = files.find((f) => f.name === "manifest.json")!
		.content as Record<string, unknown>;
	assert.equal(manifest.runId, baseEvidence.runId);
	assert.equal(manifest.harnessVersionId, baseEvidence.harnessVersionId);
	assert.equal(manifest.traceSafetyPolicyId, "trace_policy_v1");
}

// ── optional evidence adds its file, one jsonl line per entry ────────────────
{
	const files = assembleTraceBundleFiles({
		...baseEvidence,
		directives: [{ kind: "ALWAYS", text: "cite sources" }],
		memoryHits: [
			{ summary: "Cloud Infrastructure", source: "brain-digest" },
			{ factId: "fact_42", dropped: true, source: "brain-digest" },
		],
		skills: [{ kind: "skill", name: "deploy-runbook", summary: "Deploy" }],
		toolSteps: [
			{
				stepNumber: 0,
				finishReason: "tool-calls",
				toolNames: ["memory_search"],
				toolCallCount: 1,
				toolResultCount: 1,
			},
			{
				stepNumber: 1,
				finishReason: "stop",
				toolNames: [],
				toolCallCount: 0,
				toolResultCount: 0,
			},
		],
	});
	const lines = (name: string) =>
		(files.find((f) => f.name === name)!.content as string).split("\n");
	assert.equal(lines("directives.jsonl").length, 1);
	assert.equal(lines("memory-hits.jsonl").length, 2);
	assert.equal(lines("skills.jsonl").length, 1);
	assert.equal(lines("tool-calls.jsonl").length, 2);
	assert.ok(files.some((f) => f.name === "scores.json"));
}

// ── recovery.json joins back to the run and never carries partial text ──────
{
	const files = assembleTraceBundleFiles({
		...baseEvidence,
		outcome: "failure",
		assistantText: "",
		recovery: {
			recoveryRootRequestId: "rr_root_1",
			incidentId: "inc_42",
			reason: "max_attempts_exceeded",
			partialTextLength: 1234,
		},
	});
	const rec = files.find((f) => f.name === "recovery.json")!.content as Record<
		string,
		unknown
	>;
	assert.equal(rec.incidentId, "inc_42");
	assert.equal(rec.runId, baseEvidence.runId);
	assert.equal(rec.harnessVersionId, baseEvidence.harnessVersionId);
	assert.equal(rec.conversationId, baseEvidence.conversationId);
	assert.ok(
		!("partialText" in rec) && !("partialTextPrefix" in rec),
		"no partial text content in bundle",
	);
}

// ── writeTraceBundle APPLIES redaction before R2 put (the security wiring) ────
{
	const puts: Array<{ key: string; body: string }> = [];
	let writeAdmissions = 0;
	let insideFence = false;
	const fakeBucket = {
		put: async (key: string, body: string) => {
			await Promise.resolve();
			assert.ok(insideFence, "every put must finish inside the write fence");
			puts.push({ key, body: String(body) });
			return undefined;
		},
	} as unknown as R2Bucket;

	const uri = await writeTraceBundle({
		withWrite: async (write) => {
			writeAdmissions++;
			insideFence = true;
			try {
				return await write();
			} finally {
				insideFence = false;
			}
		},
		bucketName: "test-tedi-artifacts",
		bucket: fakeBucket,
		evidence: {
			...baseEvidence,
			userText: "my key is sk_live_0123456789abcdef and Bearer abc.def",
			assistantText: "ok",
		},
		knownSecrets: ["topsecretvalue"],
	});

	assert.equal(
		uri,
		"r2://test-tedi-artifacts/tedi_cto/harness/runs/tedi_cto:chat:msg-123/",
	);
	assert.equal(writeAdmissions, 1, "the bundle uses one write fence");
	assert.ok(puts.length >= 5, "all bundle files written");
	assert.ok(
		puts.every((p) =>
			p.key.startsWith("tedi_cto/harness/runs/tedi_cto:chat:msg-123/"),
		),
	);
	const allBodies = puts.map((p) => p.body).join("\n");
	assert.ok(
		!allBodies.includes("sk_live_0123456789abcdef"),
		"sk_ key never written raw",
	);
	assert.ok(
		!/Bearer abc\.def/.test(allBodies),
		"bearer token never written raw",
	);
	assert.ok(allBodies.includes(TEDIX_REDACTED), "redaction sentinel present");
}
