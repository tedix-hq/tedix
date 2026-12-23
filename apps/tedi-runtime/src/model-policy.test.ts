/** Standalone assertions for canonical per-surface model policy resolution. */
import assert from "node:assert/strict";
import {
	CLOUDFLARE_AUTO_MODEL_REF,
	PLATFORM_DEFAULT_MODEL_REF,
} from "@tedix/api-contract/schemas/model-catalog";
import {
	DEFAULT_TEDI_MODEL_POLICY,
	modelOverrideForSurface,
	normalizeModelPolicy,
	resolveSurfaceModelRef,
	turnModelForInject,
} from "./model-policy";

const CHAT_REF = "azure-openai/gpt-5.6-terra";
const CRON_REF = "azure-openai/gpt-5.6-luna";

// A missing policy never leaves a surface without a model.
assert.deepEqual(normalizeModelPolicy(null), DEFAULT_TEDI_MODEL_POLICY);
for (const surface of ["chat", "cron", "observer", "synthesis"] as const) {
	for (const policy of [undefined, DEFAULT_TEDI_MODEL_POLICY]) {
		assert.equal(
			resolveSurfaceModelRef(policy, surface),
			PLATFORM_DEFAULT_MODEL_REF,
		);
	}
}
// Missing surface refs are rejected rather than silently defaulted.
assert.throws(() => normalizeModelPolicy({ chatModelRef: CHAT_REF } as never));

// Stored Auto falls back to the observer's default deployment; chat and cron
// keep `cloudflare/auto` from the same stored policy.
const storedAuto = normalizeModelPolicy({
	chatModelRef: CLOUDFLARE_AUTO_MODEL_REF,
	cronModelRef: CLOUDFLARE_AUTO_MODEL_REF,
	observerModelRef: CLOUDFLARE_AUTO_MODEL_REF,
});
assert.equal(modelOverrideForSurface(storedAuto, "observer"), undefined);
assert.equal(
	resolveSurfaceModelRef(storedAuto, "chat"),
	CLOUDFLARE_AUTO_MODEL_REF,
);
assert.equal(
	resolveSurfaceModelRef(storedAuto, "cron"),
	CLOUDFLARE_AUTO_MODEL_REF,
);
// An explicit non-auto observer ref is kept, even beside an auto chat ref.
assert.deepEqual(
	modelOverrideForSurface(
		normalizeModelPolicy({
			chatModelRef: CLOUDFLARE_AUTO_MODEL_REF,
			cronModelRef: CLOUDFLARE_AUTO_MODEL_REF,
			observerModelRef: "workers-ai/@cf/openai/gpt-oss-120b",
		}),
		"observer",
	),
	{ modelRef: "workers-ai/@cf/openai/gpt-oss-120b" },
);

// Each surface uses its own ref; synthesis falls back to chat when unset.
const policy = normalizeModelPolicy({
	chatModelRef: CHAT_REF,
	cronModelRef: CRON_REF,
	observerModelRef: CRON_REF,
	synthesisModelRef: "azure-openai/gpt-6-luna",
});
assert.equal(resolveSurfaceModelRef(policy, "chat"), CHAT_REF);
assert.equal(resolveSurfaceModelRef(policy, "cron"), CRON_REF);
assert.equal(
	resolveSurfaceModelRef(policy, "synthesis"),
	"azure-openai/gpt-6-luna",
);
assert.equal(
	resolveSurfaceModelRef(
		{ ...policy, synthesisModelRef: undefined },
		"synthesis",
	),
	CHAT_REF,
);

// A per-turn model rides only on a reply-draft inject or a person's pick; any
// other turn, or a malformed selection, keeps the tedi's own policy.
const draftModel = {
	modelRef: CRON_REF,
	generation: { reasoningEffort: "low", maxOutputTokens: 1500 },
};
assert.deepEqual(
	turnModelForInject({ source: "reply-draft:v6:owner", turnModel: draftModel }),
	draftModel,
);
assert.equal(
	turnModelForInject({ source: "automation-queue", turnModel: draftModel }),
	undefined,
);
assert.equal(turnModelForInject({ turnModel: draftModel }), undefined);
assert.equal(
	turnModelForInject({
		source: "reply-draft:v6:owner",
		turnModel: { modelRef: "not a ref" },
	}),
	undefined,
);
assert.deepEqual(
	turnModelForInject({ turnModel: { modelRef: "cloudflare/auto" } }, true),
	{ modelRef: "cloudflare/auto" },
);
