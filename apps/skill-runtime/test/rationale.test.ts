import assert from "node:assert/strict";
import { mock, test } from "bun:test";
import {
	buildWorkflowRationalePayload,
	RationaleEventSchema,
	workflowRationaleIdempotencyKey,
} from "../src/rationale-payload";

const parsed = RationaleEventSchema.parse({
	gate: "step_do_failure",
	stepName: "publish report",
	stepCount: 2,
	attempt: 3,
	retryable: false,
	durationMs: 42,
	error: {
		name: "McpPermanentError",
		message: "CAPABILITY_NOT_DECLARED: cms.publish",
		code: "CAPABILITY_NOT_DECLARED",
	},
});

assert.deepEqual(parsed, {
	gate: "step_do_failure",
	stepName: "publish report",
	stepCount: 2,
	attempt: 3,
	retryable: false,
	durationMs: 42,
	error: {
		name: "McpPermanentError",
		message: "CAPABILITY_NOT_DECLARED: cms.publish",
		code: "CAPABILITY_NOT_DECLARED",
	},
});

const rationale = buildWorkflowRationalePayload({
	runId: "run-1",
	skillId: "skill-1",
	skillSlug: "weekly-report",
	tediId: "tedi-1",
	orgId: "org-1",
	...parsed,
});

assert.deepEqual(rationale.evidence, {
	kind: "skill_workflow_step",
	skillId: "skill-1",
	skillSlug: "weekly-report",
	runId: "run-1",
	runUri: "skill://runs/run-1",
	stepName: "publish report",
	stepCount: 2,
	error: {
		name: "McpPermanentError",
		message: "CAPABILITY_NOT_DECLARED: cms.publish",
		code: "CAPABILITY_NOT_DECLARED",
	},
	durationMs: 42,
	attempt: 3,
	retryable: false,
	errorArtifactUri:
		"skill://weekly-report/runs/run-1/outputs/x:publish%20report.error.json",
	blameChain: [
		{
			component: "skill",
			id: "skill-1",
			contribution: "high",
			reason: "CAPABILITY_NOT_DECLARED: cms.publish",
		},
	],
});

for (const [stepName, message] of [
	["a".repeat(200), "long step failed"],
	["🧪".repeat(20), "Unicode step failed"],
] as const) {
	const failure = RationaleEventSchema.parse({
		gate: "step_do_failure",
		stepName,
		error: { name: "Error", message },
	});
	const failureRationale = buildWorkflowRationalePayload({
		runId: "run-1",
		skillId: "skill-1",
		skillSlug: "weekly-report",
		tediId: "tedi-1",
		orgId: "org-1",
		...failure,
	});

	assert.equal(failureRationale.outcome, message);
	assert.deepEqual(failureRationale.evidence.error, {
		name: "Error",
		message,
	});
	assert.equal(failureRationale.evidence.errorArtifactUri, null);
}

const pauseGate = {
	runId: "run-1",
	executionEpoch: 2,
	gate: "wait_for_event_pause" as const,
	stepName: "operator approval",
	stepCount: 1,
};
assert.equal(
	await workflowRationaleIdempotencyKey(pauseGate),
	await workflowRationaleIdempotencyKey(pauseGate),
);
assert.notEqual(
	await workflowRationaleIdempotencyKey(pauseGate),
	await workflowRationaleIdempotencyKey({
		...pauseGate,
		gate: "wait_for_event_resume",
	}),
);
assert.notEqual(
	await workflowRationaleIdempotencyKey({
		...pauseGate,
		gate: "step_do_failure",
		attempt: 1,
	}),
	await workflowRationaleIdempotencyKey({
		...pauseGate,
		gate: "step_do_failure",
		attempt: 2,
	}),
);

mock.module("cloudflare:workers", () => ({
	WorkerEntrypoint: class {},
}));

test("the workflow rationale bridge delegates the write and links it to the admitted run", async () => {
	const { RationaleBridge } = await import("../src/rationale");
	const props = {
		runId: "run-1",
		skillId: "skill-1",
		skillSlug: "weekly-report",
		tediId: crypto.randomUUID(),
		orgId: crypto.randomUUID(),
		rationaleMode: "all",
		executionEpoch: 0,
		serviceToken: "test-token",
	};
	const fetch = mock(async (request: Request) => {
		assert.equal(new URL(request.url).pathname, "/rpc/rationaleRecords/create");
		assert.equal(request.headers.get("X-Service-Binding"), "true");
		assert.equal(request.headers.get("X-Tedix-Tedi-Scopes"), "tedis:write");
		assert.equal(request.headers.get("X-Tedix-Tedi-Id"), props.tediId);
		assert.equal(request.headers.get("X-Tedix-Org-Id"), props.orgId);
		const { json } = (await request.json()) as {
			json: { runId: string; tediId: string; orgId: string };
		};
		assert.equal(json.runId, props.runId);
		assert.equal(json.tediId, props.tediId);
		assert.equal(json.orgId, props.orgId);
		return Response.json({ json: { id: "rationale-1" } });
	});
	const bridge = Object.assign(new RationaleBridge(), {
		env: { API_SERVICE: { fetch } },
		ctx: { props },
	});

	assert.equal(
		await bridge.record({
			gate: "workflow_dispatch",
			runId: "untrusted-run",
			tediId: "untrusted-tedi",
			orgId: "untrusted-org",
		}),
		true,
	);
	assert.equal(fetch.mock.calls.length, 1);
});
