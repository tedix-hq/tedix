import assert from "node:assert/strict";
import { facetWorkflowTurnProbe } from "../test/tedi-do";
import {
	isDurableObjectDeploymentResetError,
	isDurableObjectTurnResetError,
	isTransientWorkflowRedriveError,
	recoverDurableObjectDeploymentReset,
	recoverDurableObjectTurnReset,
} from "./durable-object-recovery";

assert.equal(
	isDurableObjectDeploymentResetError(
		new Error("Durable Object reset because its code was updated."),
	),
	true,
);
assert.equal(
	isDurableObjectDeploymentResetError(new Error("provider timeout")),
	false,
);

let recoveryCalls = 0;
const recovered = await recoverDurableObjectDeploymentReset(async () => {
	recoveryCalls += 1;
	if (recoveryCalls === 1) {
		throw new Error("Durable Object reset because its code was updated.");
	}
	return "recovered";
});
assert.equal(recovered, "recovered");
assert.equal(recoveryCalls, 2);

let failureCalls = 0;
await assert.rejects(
	recoverDurableObjectDeploymentReset(async () => {
		failureCalls += 1;
		throw new Error("tool failed after an external write");
	}),
	/external write/,
);
assert.equal(failureCalls, 1);

assert.equal(
	isDurableObjectTurnResetError(
		new Error("The isolate exceeded its memory limit and was reset"),
	),
	true,
);
const wake = facetWorkflowTurnProbe({
	facetTurn: async () =>
		wake.facetInputs.length === 1
			? {
					assistantText: "",
					turnError:
						"Internal error in Durable Object storage caused object to be reset",
				}
			: { assistantText: "recovered turn", turnError: null },
});
await recoverDurableObjectTurnReset(() =>
	wake.run({
		trustedInstructionOrigin: "cron",
		workItemId: "work-1",
		homeRunId: "home-1",
	}),
);
assert.deepEqual(
	wake.prepared.map((input) => input.freshHistory),
	[true, true],
);
assert.equal(wake.commits.length, 1);
assert.equal(wake.commits[0]?.assistantText, "recovered turn");

const inactive =
	"Connection closed: this Durable Object instance is no longer active. Reconnect or retry the request.";
for (const message of [inactive, `SQL query failed: ${inactive}`]) {
	assert.equal(isDurableObjectTurnResetError(new Error(message)), true);
	assert.equal(isTransientWorkflowRedriveError(message), true);
}

// (b) DEPLOY-WINDOW DO RESETS: terminal reconciliation also handles losses that
// cannot be retried at the parent RPC boundary, including Workflow-engine and
// gateway failures plus a registry wait that exhausted its deadline.
for (const message of [
	"Durable Object reset because its code was updated.",
	"The isolate exceeded its memory limit and was reset",
	"Worker exceeded memory limit",
	"out of memory",
	"internal error: durable object was reset",
	"Internal error in Durable Object storage caused object to be reset; reference = abc123",
	// Research delegation that died after 22 minutes of native reads.
	"Attempt failed due to internal workflows error",
	// Delegated turns that were mid-step when a deploy retired the parent.
	"Network connection lost.",
	"Alarm memory-limit strike 1/3; resetting isolate (#1825)",
	"SdkError: Version negotiation probe failed: Connection closed during the version negotiation probe",
	"FACET_TOOL_REGISTRY_UNAVAILABLE: the parent must rebuild this turn before tools can execute",
]) {
	assert.equal(
		isTransientWorkflowRedriveError(new Error(message)),
		true,
		`transient runtime loss re-drives: ${message}`,
	);
}
// A genuine turn failure is NOT a transient reset — it must still seal failure.
for (const message of [
	"provider timeout",
	"Execution timed out after 600000ms",
	"cron_tool_failure",
	"empty_assistant_message",
	"tool failed after an external write",
	"Connection closed by the provider",
	"R2 storage request failed: connection reset",
	"KV storage read failed: connection reset by peer",
]) {
	assert.equal(
		isTransientWorkflowRedriveError(new Error(message)),
		false,
		`a real turn failure does not re-drive: ${message}`,
	);
}
