import assert from "node:assert/strict";
import { facetWorkflowTurnProbe } from "../test/tedi-do";
import {
	isDurableObjectTurnResetError,
	isTransientWorkflowRedriveError,
	recoverDurableObjectDeploymentReset,
	recoverDurableObjectTurnReset,
} from "./durable-object-recovery";
import { FacetWakeGate } from "./facet-wake-gate";
import { turnStartFailureWorkflowResult } from "./turn-start-failure";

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

// After a memory-limit reset, a large tedi (cto-rebind) holds many facets with
// unfinished turns. The root's alarm drives the next facet five seconds into a
// slow one, so every facet opened Pi and resumed together in one isolate.
{
	let clock = 0;
	let activeTurns = 0;
	const gate = new FacetWakeGate(
		() => activeTurns,
		2,
		() => clock,
	);
	const opened: string[] = [];
	const heartbeat = () => ({ next: clock + 30_000, stamp: 1 });
	const forward = async (target: { key: string }) => {
		opened.push(target.key);
		return heartbeat();
	};
	const drive = { capability: "cf:facet-wake", payload: { type: "drive" } };
	const wake = (key: string) => gate.route({ key, data: "[]" }, drive, forward);
	const replies = await Promise.all(
		Array.from({ length: 12 }, (_, index) => wake(`facet-${index}`)),
	);
	assert.deepEqual(opened, ["facet-0", "facet-1"]);
	assert.equal(
		replies.filter((reply) => "busy" in (reply as object)).length,
		10,
	);
	// A facet already running keeps its own heartbeat while others wait.
	clock += 30_000;
	assert.deepEqual(await wake("facet-0"), heartbeat());
	assert.deepEqual(await wake("facet-5"), { busy: true });
	// Admitted turns share the same limit.
	await gate.route({ key: "facet-1", data: "[]" }, drive, async () => ({
		next: null,
		stamp: 0,
	}));
	activeTurns = 1;
	assert.deepEqual(await wake("facet-5"), { busy: true });
	activeTurns = 0;
	assert.deepEqual(await wake("facet-5"), heartbeat());
	// A running facet that stops reporting frees its slot.
	clock += 46_000;
	assert.deepEqual(await wake("facet-6"), heartbeat());
	// Other lifecycle routes are not gated.
	assert.equal(
		await gate.route(
			{ key: "facet-9", data: "[]" },
			{ capability: "cf:schedule" },
			async () => "routed",
		),
		"routed",
	);
}

// (b) DEPLOY-WINDOW DO RESETS: terminal reconciliation also handles losses that
// cannot be retried at the parent RPC boundary, including Workflow-engine and
// gateway failures plus a registry wait that exhausted its deadline.
for (const message of [
	"The isolate exceeded its memory limit and was reset",
	"Worker exceeded memory limit",
	"out of memory",
	"internal error: durable object was reset",
	"Internal error in Durable Object storage caused object to be reset; reference = abc123",
	// Research delegation that died after 22 minutes of native reads.
	"Attempt failed due to internal workflows error",
	// Delegated turns that were mid-step when a deploy retired the parent.
	"Network connection lost.",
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

// A turn that can never start ends on its second try; an outage keeps retrying.
for (const [message, ends] of [
	["Incomplete Home-supervised MCP authority context", true],
	["Network connection lost.", false],
	["MCP gateway returned 503", false],
] as const) {
	const probe = facetWorkflowTurnProbe({
		fields: {
			async prepareMcpFacetTurn() {
				throw new Error(message);
			},
		},
	});
	const error = await probe.run({}).then(
		() => assert.fail("the start must fail"),
		(thrown: unknown) => thrown,
	);
	assert.equal(turnStartFailureWorkflowResult(error, 1), null);
	assert.equal(Boolean(turnStartFailureWorkflowResult(error, 2)), ends);
}
