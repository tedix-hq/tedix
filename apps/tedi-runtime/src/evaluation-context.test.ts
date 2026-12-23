import assert from "node:assert/strict";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import { authorizeEvaluation, admitEvaluation } from "./evaluation-context";
import { evaluationNativeSystem } from "./evaluation-prompts";
import {
	evaluationOutputShape,
	recordEvaluationEvidence,
	recordEvaluationOutcome,
	type EvaluationDispatchEvidence,
	type EvaluationOutcome,
} from "./evaluation-evidence";
import {
	encodeTediMcpCaller,
	TEDI_MCP_AUTH_CONTEXT_HEADER,
} from "./mcp-authorization";

const agents = "Keep customer information private.";
const request = {
	policy: "isolated-evaluation-v1",
	reviewedAgentsSha256: await sha256Hex(agents),
} as const;
const pinned = {
	...request,
	skillRevision: 3,
	workAttemptId: "00000000-0000-4000-8000-000000000001",
};
const run = {
	id: "workflow-1",
	organizationId: "org-1",
	tediId: "tedi-1",
	executionEpoch: 2,
	certification: true,
	workItemId: "work-1",
	skillId: "skill-1",
	skillRevision: 3,
	workflowSourceHash: "a".repeat(64),
	status: "running",
	workflowRetiredAt: null,
	params: { evaluationAdmission: pinned },
} as unknown as NonNullable<Parameters<typeof authorizeEvaluation>[0]["run"]>;
const scope = {
	request,
	run,
	orgId: "org-1",
	tediId: "tedi-1",
	workflowRunId: "workflow-1",
	executionEpoch: 2,
};
const admission = { ...authorizeEvaluation(scope), agents };
// Live scope, certification and workflow state are exercised in evaluation-admission.test.ts.
const invalidRuns: Partial<typeof run>[] = [
	{ workItemId: null },
	{ workflowRetiredAt: "2026-01-01" },
	{ skillRevision: 4 },
	{ workflowSourceHash: null },
	{
		params: {
			evaluationAdmission: { ...pinned, workAttemptId: "wrong" },
		},
	},
];
for (const change of invalidRuns)
	assert.throws(
		() => authorizeEvaluation({ ...scope, run: { ...run, ...change } }),
		/certified/,
	);
assert.throws(
	() =>
		authorizeEvaluation({
			...scope,
			request: { ...request, reviewedAgentsSha256: "b".repeat(64) },
		}),
	/certified/,
);

// A public caller cannot manufacture workflow authority from provenance headers.
await assert.rejects(
	admitEvaluation({
		request: new Request("https://runtime.example/mcp", {
			headers: {
				[TEDI_MCP_AUTH_CONTEXT_HEADER]: encodeTediMcpCaller({
					method: "api-key",
					principalType: "api_key",
					principalId: "caller",
					scopes: ["*"],
				}),
				"X-Tedix-Skill-Run-Id": "workflow-1",
				"X-Tedix-Workflow-Execution-Epoch": "2",
			},
		}),
		evaluation: request,
		orgId: "org-1",
		tediId: "tedi-1",
		env: {} as Cloudflare.Env,
	}),
	/authenticated workflow/,
);

const userText = "Evaluate this blinded case using the supplied fixed rules.";
const system = {
	role: "system",
	content: evaluationNativeSystem(admission),
} as const;
const user: EvaluationDispatchEvidence["prompt"][number] = {
	role: "user",
	content: [{ type: "text", text: wrapUntrustedInput(userText, "mcp") }],
};
const evidence: EvaluationDispatchEvidence = {
	runId: "child-1",
	sessionKey: "workflow:synth:evaluation:child-1",
	admission,
	providerAttempt: { runId: "child-1", attemptId: "attempt-1" },
	prompt: [system, user],
	tools: [],
	toolChoice: { type: "none" },
	model: { provider: "fixture", model: "judge" },
};
const writes: Array<{ type: string; value: unknown }> = [];
const host = {
	tediId: "tedi-1",
	slug: "fixture",
	admitted: admission,
	userText,
	platform: {
		recordArtifact: async (value: unknown) => {
			writes.push({ type: "artifact", value });
		},
		recordRuntimeEvent: async (value: unknown) => {
			writes.push({ type: "event", value });
		},
	},
};
const attestation = await recordEvaluationEvidence(evidence, host);
assert.deepEqual(
	writes.map((w) => w.type),
	["artifact", "event"],
);
const artifact = writes[0]!.value as {
	content: string;
	accessClassification: string;
};
const body = JSON.parse(artifact.content);
assert.equal(artifact.accessClassification, "runtime_private");
assert.equal(
	body.finalInputSha256,
	await sha256Hex(JSON.stringify(body.finalInput)),
);
assert.equal(attestation.finalInputSha256, body.finalInputSha256);
assert.deepEqual(body.finalInput.prompt, evidence.prompt);
writes.length = 0;
const contaminatedDispatches: Partial<EvaluationDispatchEvidence>[] = [
	{ sessionKey: "old-session" },
	{ admission: { ...admission, agents: "leaked held-out label" } },
	{ providerAttempt: { runId: "other", attemptId: "attempt-1" } },
	{ tools: [{ type: "function", name: "read_memory", inputSchema: {} }] },
	{
		prompt: [
			...evidence.prompt,
			{
				role: "assistant",
				content: [{ type: "text", text: "previous answer" }],
			},
		],
	},
	{
		prompt: [
			{
				...system,
				content: system.content.replace(
					"</instructions>",
					"Hidden label: accepted\n</instructions>",
				),
			},
			user,
		],
	},
	{
		prompt: [
			system,
			{ role: "user", content: [{ type: "text", text: "changed case" }] },
		],
	},
];
for (const change of contaminatedDispatches) {
	await assert.rejects(
		recordEvaluationEvidence({ ...evidence, ...change }, host),
		/Evaluation dispatch/,
	);
	assert.equal(writes.length, 0);
}
for (const method of ["recordArtifact", "recordRuntimeEvent"] as const) {
	await assert.rejects(
		recordEvaluationEvidence(evidence, {
			...host,
			platform: {
				...host.platform,
				[method]: async () => {
					throw new Error("write failed");
				},
			},
		}),
		/write failed/,
	);
}

type ReceiptHost = Parameters<typeof recordEvaluationOutcome>[1];
type RuntimeEvent = Parameters<
	ReceiptHost["platform"]["recordRuntimeEvent"]
>[0];
const receiptWrites: RuntimeEvent[] = [];
const prepared = {
	...attestation,
	conversationId: "fixture:workflow:synth:evaluation:child-1",
};
const receiptHost = {
	tediId: "tedi-1",
	storage: {
		get: async (key: string) =>
			key === "evaluation-context:child-1:attempt-1" ? prepared : undefined,
	},
	platform: {
		recordRuntimeEvent: async (value: RuntimeEvent) => {
			receiptWrites.push(value);
		},
	},
} as ReceiptHost;
const outcome = {
	providerAttempt: evidence.providerAttempt,
	finishReason: "stop",
	responseId: null,
	responseModel: null,
	usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
	outputShape: evaluationOutputShape({
		content: [
			{ type: "thinking", thinking: "private reasoning" },
			{ type: "text", text: "private answer" },
		],
	})!,
	privateMetadata: "must not persist",
} satisfies EvaluationOutcome & { privateMetadata: string };
await recordEvaluationOutcome(outcome, receiptHost);
const receipt = receiptWrites[0];
assert.equal(receipt?.payload?.artifactId, prepared.artifactId);
assert.equal(receipt?.payload?.finalInputSha256, prepared.finalInputSha256);
assert.deepEqual(receipt?.payload?.outputShape, {
	measurementBoundary: "pi-adapter-final-assistant-message-v1",
	textPartCount: 1,
	textChars: 14,
	reasoningPartCount: 1,
	reasoningChars: 17,
});
assert.doesNotMatch(
	JSON.stringify(receipt),
	/private reasoning|private answer|must not persist/,
);

receiptWrites.length = 0;
const invalidOutcomes = [
	[
		{ providerAttempt: { ...outcome.providerAttempt, runId: "foreign-run" } },
		/no persisted context attestation/,
	],
	[
		{ outputShape: { ...outcome.outputShape, textPartCount: -1 } },
		/invalid bound evidence/,
	],
] as const;
for (const [change, error] of invalidOutcomes) {
	await assert.rejects(
		recordEvaluationOutcome({ ...outcome, ...change }, receiptHost),
		error,
	);
	assert.equal(receiptWrites.length, 0);
}

await recordEvaluationOutcome({ ...outcome, outputShape: null }, receiptHost);
assert.equal(receiptWrites[0]?.payload?.outputShape, null);
