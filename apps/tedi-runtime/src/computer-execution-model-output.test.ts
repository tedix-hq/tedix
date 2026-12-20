import assert from "node:assert/strict";
import { computerExecutionModelOutput as project } from "./computer-execution-model-output";

const preview = (output: unknown) => JSON.parse(project({ output }).value);

// An unavailable observation must not present internal continuation state as
// process state. A terminal receipt with the same marker still reports its result.
const unavailable = {
	executionId: "unobserved",
	observation: "unavailable",
	terminal: false,
	running: true,
	status: "running",
	job: { running: true, status: "running" },
};
const unavailableBefore = JSON.stringify(unavailable);
const { hint, ...unknownOutcome } = preview(unavailable);
assert.deepEqual(unknownOutcome, {
	executionId: "unobserved",
	observation: "unavailable",
	terminal: false,
	outcome: "unknown",
});
assert.match(hint, /do not repeat the command or poll/);
assert.equal(JSON.stringify(unavailable), unavailableBefore);

const terminal = {
	executionId: "done",
	observation: "unavailable",
	terminal: true,
	exitCode: 0,
	stdout: "PASS\n",
};
assert.deepEqual(preview(terminal), terminal);

const refusal = {
	executed: false,
	error: "Computer is starting",
	context: { leaseId: "pending-lease" },
};
assert.deepEqual(project({ output: refusal }), {
	type: "text",
	value: JSON.stringify(refusal),
});

// Wait receipts repeat the job at the root. Keep the outcome, artifact links
// and unexpected failure details even when the duplicated job is dropped.
const result = {
	terminal: true,
	exitCode: 1,
	artifactRefs: ["r2://retained/stdout.log"],
	artifactRowPersistence: { status: "failed", error: "Index unavailable" },
	failureDetail: { code: "index_unavailable", retryable: true },
};
const job = {
	...result,
	id: "finished",
	command: "printf 'PASS\\n'",
	context: { runId: "admitted-run" },
	stdoutTail: "head" + "x".repeat(12_000) + "tail",
	stderrTail: "e".repeat(15_000),
};
const receipt = { ...job, executionId: job.id, job };
const retained = JSON.stringify(receipt);
const { stdout, stderr, modelPreview, ...details } = preview(receipt);
assert.deepEqual(details, { ...result, executionId: "finished" });
assert.match(
	stdout,
	/^headx{1996}\n\[.*8008 characters omitted.*\]\nx{1996}tail$/,
);
assert.ok(stderr.length < 4_100);
assert.equal(modelPreview.truncated, true);
assert.deepEqual(modelPreview.omittedCharacters, {
	stdout: 8_008,
	stderr: 11_000,
});
assert.match(modelPreview.instruction, /do not rerun/);
assert.equal(JSON.stringify(receipt), retained);

// A conflicting job can carry its own result and two distinct stream values.
const root = {
	executionId: "root-execution",
	terminal: false,
	exitCode: null,
	error: "Root observation failed",
};
const jobResult = {
	id: "different-execution",
	terminal: true,
	exitCode: 7,
	error: "Job execution failed",
	artifactWriteStatus: { status: "failed", error: "Object write failed" },
};
const { job: conflict, ...rootResult } = preview({
	...root,
	job: {
		...jobResult,
		command: "private command",
		stdout: "a".repeat(8_000),
		stdoutTail: "b".repeat(9_000),
	},
});
assert.deepEqual(rootResult, root);
const {
	stdout: jobStdout,
	stdoutTail: jobStdoutTail,
	modelPreview: jobPreview,
	...jobDetails
} = conflict;
assert.deepEqual(jobDetails, jobResult);
assert.ok(jobStdout.startsWith("a") && jobStdout.length < 4_100);
assert.ok(jobStdoutTail.startsWith("b") && jobStdoutTail.length < 4_100);
assert.deepEqual(jobPreview.omittedCharacters, {
	stdout: 4_000,
	stdoutTail: 5_000,
});

// A matching preview can hide a difference in the original streams.
const head = "a".repeat(3_000);
const tail = "z".repeat(3_000);
const samePreview = preview({
	executionId: "same-preview",
	stdout: head + "root" + tail,
	job: { stdoutTail: head + "diff" + tail },
});
assert.equal(samePreview.job.stdout, samePreview.stdout);
