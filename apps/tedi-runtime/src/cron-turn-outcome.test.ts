/**
 * Regression: a cron turn whose tool work FAILED must re-drive, not seal
 * success. Tool errors are fail-soft (returned to the model as `{ error }`,
 * never thrown), so `turnError` is blind to them and assistant prose cannot be
 * allowed to paint their terminal status green.
 */
import assert from "node:assert/strict";
import {
	CRON_TURN_MAX_STEPS,
	cronTurnMaxSteps,
	facetToolResultIndicatesFailure,
	facetTurnFailureReason,
} from "./cron-turn-outcome";

// A stream error must not be swallowed by silent maintenance success.
assert.equal(
	facetTurnFailureReason({
		turnError: "stream aborted",
		assistantText: "",
		isCronTurn: true,
		hadToolError: false,
	}),
	"stream aborted",
	"turnError re-drives regardless of origin",
);

assert.equal(
	facetTurnFailureReason({
		turnError: null,
		assistantText: "done",
		isCronTurn: false,
		hadToolError: false,
	}),
	null,
	"a user turn with prose succeeds",
);
assert.equal(
	facetTurnFailureReason({
		turnError: null,
		assistantText: "consolidated 4 facts",
		isCronTurn: true,
		hadToolError: true,
	}),
	"cron_tool_failure",
	"cron prose cannot paint an observed tool failure green",
);

assert.equal(
	facetTurnFailureReason({
		turnError: null,
		assistantText: "",
		isCronTurn: true,
		hadToolError: false,
	}),
	null,
	"a silent cron turn with clean tool work seals success",
);

assert.equal(
	facetTurnFailureReason({
		turnError: null,
		assistantText: "",
		isCronTurn: true,
		hadToolError: true,
	}),
	"cron_tool_failure",
	"a silent cron turn with a failed tool proxy call re-drives instead of sealing success",
);

assert.equal(
	cronTurnMaxSteps(1),
	1,
	"a cron turn cannot raise a tighter policy limit",
);
assert.equal(
	cronTurnMaxSteps(null),
	CRON_TURN_MAX_STEPS,
	"an ungoverned (null) interactive ceiling still gets the cron cap",
);

assert.equal(
	facetToolResultIndicatesFailure({ isError: true, content: [] }),
	true,
	"native MCP error envelopes remain mechanical failures",
);
assert.equal(facetToolResultIndicatesFailure({ ok: true }), false);
assert.equal(facetToolResultIndicatesFailure({ result: null }), false);

// A rejected review is a completed review, not failed maintenance. Preserve
// its typed evidence decision and do not replay model/tool effects on the
// same run merely because an attempted Work completion returned a gate error.
for (const isCronTurn of [false, true]) {
	assert.equal(
		facetTurnFailureReason({
			turnError: null,
			assistantText: "Evidence rejected: missing proof",
			isCronTurn,
			workItemId: "review-item",
			hadToolError: true,
		}),
		null,
	);
	assert.equal(
		facetTurnFailureReason({
			turnError: null,
			assistantText: "",
			isCronTurn,
			workItemId: "review-item",
			hadToolError: true,
		}),
		"empty_assistant_message",
	);
	assert.equal(
		facetTurnFailureReason({
			turnError: "stream aborted",
			assistantText: "partial",
			isCronTurn,
			workItemId: "review-item",
			hadToolError: true,
		}),
		"stream aborted",
	);
}
