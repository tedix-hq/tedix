import { strict as assert } from "node:assert";
import { withCompletionEvidence } from "@tedix/api-contract/utils/completion-evidence";
import {
	compactPublicWorkstationJobReadReceipt,
	sanitizePublicWorkstationJobReceipt,
} from "./workstation-job-receipt";

const result = sanitizePublicWorkstationJobReceipt({
	jobId: "job-1",
	processId: "job-1",
	job: {
		id: "job-1",
		processId: "job-1",
		process: { id: "job-1", pid: 42 },
		error: "process not found: job-1",
		evidence: {
			eventType: "workstation.process.started",
			processId: "job-1",
		},
	},
});

assert.deepEqual(result, {
	jobId: "job-1",
	id: "job-1",
	error: "job not found: job-1",
	evidence: { eventType: "workstation.job.started" },
});

const compactReadReceipt = compactPublicWorkstationJobReadReceipt({
	ok: true,
	found: true,
	job: {
		id: "test-1",
		command: "large command that the polling caller already knows",
		context: { repeated: "large authority projection" },
		terminal: true,
		running: false,
		exitCode: 0,
		stdoutTail: `${"discarded".repeat(125)}${"x".repeat(8_000)}`,
		artifactRefs: ["r2://complete-stdout"],
	},
	workstation: { metadata: { repeated: "large workstation projection" } },
	workstationLease: { metadata: { repeated: "large lease projection" } },
});
assert.equal(compactReadReceipt.ok, true);
assert.equal(compactReadReceipt.found, true);
assert.equal(compactReadReceipt.terminal, true);
assert.equal(compactReadReceipt.exitCode, 0);
assert.deepEqual(compactReadReceipt.artifactRefs, ["r2://complete-stdout"]);
assert.equal("command" in compactReadReceipt, false);
assert.equal("context" in compactReadReceipt, false);
assert.equal("workstation" in compactReadReceipt, false);
assert.equal("workstationLease" in compactReadReceipt, false);
assert.match(String(compactReadReceipt.stdoutTail), /truncated/i);
assert.doesNotMatch(String(compactReadReceipt.stdoutTail), /discarded/);
assert.equal(
	String(compactReadReceipt.stdoutTail).endsWith("x".repeat(8_000)),
	true,
);

for (const observation of ["unavailable", "generation_replaced"]) {
	assert.deepEqual(
		compactPublicWorkstationJobReadReceipt({ ok: false, observation }),
		{ ok: false, observation },
	);
}
assert.deepEqual(
	compactPublicWorkstationJobReadReceipt({
		ok: false,
		observation: "raw private provider error",
	}),
	{ ok: false },
);

assert.deepEqual(
	compactPublicWorkstationJobReadReceipt({
		ok: false,
		status: 403,
		error: "Forbidden",
		body: {
			error: "process access denied",
			retryable: false,
			command: "private command",
			credentials: { password: "must-not-leak" },
			workstationLease: { metadata: "large private envelope" },
		},
	}),
	{ ok: false, error: "job access denied", status: 403, retryable: false },
);

const redacted = compactPublicWorkstationJobReadReceipt({
	ok: false,
	error: "Conflict",
	body: { error: `Bearer privatecredential ${"x".repeat(3_000)}` },
});
assert.equal(String(redacted.error).includes("privatecredential"), false);
assert.equal(String(redacted.error).length, 2_000);
assert.deepEqual(
	compactPublicWorkstationJobReadReceipt({
		ok: false,
		error: "Forbidden",
		body: "private raw body",
	}),
	{ ok: false, error: "Forbidden" },
);
assert.deepEqual(
	compactPublicWorkstationJobReadReceipt({
		ok: true,
		body: { error: "not a failure", retryable: true },
	}),
	{ ok: true },
);

for (const [outcome, expectedStatus] of [
	[{ exitCode: 1 }, "failed"],
	[{ exitCode: null, canceled: true }, "canceled"],
	[{ exitCode: null, timedOut: true }, "failed"],
] as const) {
	const receipt = compactPublicWorkstationJobReadReceipt({
		ok: true,
		found: true,
		job: { terminal: true, running: false, ...outcome },
	});
	const evidence = withCompletionEvidence(
		"read_execution",
		{ ...receipt, jobId: "job-1" },
		{ key: "read_execution:job-1" },
	).completionEvidence as { status: string; supportedClaims: string[] };
	assert.equal(evidence.status, expectedStatus);
	assert.deepEqual(evidence.supportedClaims, []);
}

// A tedi-runtime request timeout is not a job failure: the marker and the wait
// duration survive compaction so the exec tool can return a running receipt.
assert.deepEqual(
	compactPublicWorkstationJobReadReceipt({
		ok: false,
		error: "workstation process/status timed out after 120000ms",
		requestTimedOut: true,
		waitedMs: 120_000,
	}),
	{
		ok: false,
		error: "workstation job/status timed out after 120000ms",
		requestTimedOut: true,
		waitedMs: 120_000,
	},
);
