import assert from "node:assert/strict";
import {
	buildHarnessComponents,
	componentsEqual,
	parseLoopPolicyComponent,
	runEventIds,
	traceBundleId,
	traceReferenceEventIds,
} from "@tedix/context-core/harness-version";

const RUN = "5eed0042-0000-4000-8000-000000000042:chat:777";

async function main() {
	const baseInputs = {
		systemPrompt: "You are a Tedix agent (a tedi).",
		model: "gpt-5.6-terra",
		directiveProvenanceHashes: ["aaa", "bbb"],
		mcpAppSlug: "cto",
		runtimeKind: "agent",
	};
	const base = await buildHarnessComponents(baseInputs);
	const reordered = await buildHarnessComponents({
		...baseInputs,
		directiveProvenanceHashes: ["bbb", "aaa"],
	});
	assert.ok(
		componentsEqual(base, reordered),
		"directive provenance order is insignificant",
	);

	for (const change of [
		{ systemPrompt: "Different prompt" },
		{ model: "gpt-6" },
		{ directiveProvenanceHashes: ["aaa", "ccc"] },
		{ mcpAppSlug: "support" },
		{ runtimeKind: "container" },
	]) {
		const changed = await buildHarnessComponents({ ...baseInputs, ...change });
		assert.ok(
			!componentsEqual(base, changed),
			`expected bump for ${Object.keys(change)}`,
		);
	}

	// ── loop_policy: absent unless supplied, then stamped as a readable descriptor ─
	assert.equal(
		base.loop_policy,
		undefined,
		"loop_policy absent when not supplied",
	);
	const loopPolicy = { maxSteps: 40, finalStepStop: "toolChoice:none" };
	const withLoop = await buildHarnessComponents({ ...baseInputs, loopPolicy });
	assert.equal(
		withLoop.loop_policy,
		"maxSteps=40;finalStep=toolChoice:none",
		"loop_policy descriptor is human-readable + stable",
	);
	assert.ok(
		!componentsEqual(base, withLoop),
		"adding loop_policy changes the component set",
	);
	// ── A loop-policy change forces a bump (max steps OR stop rule) ────────────
	const stepsChanged = await buildHarnessComponents({
		...baseInputs,
		loopPolicy: { ...loopPolicy, maxSteps: 24 },
	});
	assert.ok(
		!componentsEqual(withLoop, stepsChanged),
		"max-step change → loop_policy bump",
	);
	const stopChanged = await buildHarnessComponents({
		...baseInputs,
		loopPolicy: { ...loopPolicy, finalStepStop: "stepCountIs" },
	});
	assert.ok(
		!componentsEqual(withLoop, stopChanged),
		"final-step stop-rule change → loop_policy bump",
	);

	assert.deepEqual(parseLoopPolicyComponent(stepsChanged.loop_policy), {
		...loopPolicy,
		maxSteps: 24,
	});
	assert.deepEqual(
		parseLoopPolicyComponent("maxSteps=200;finalStep=toolChoice:none"),
		{ maxSteps: 200, finalStepStop: "toolChoice:none" },
		"parse accepts the maximum stored step ceiling",
	);
	for (const bad of [
		undefined,
		null,
		"",
		"garbage",
		"maxSteps=;finalStep=toolChoice:none",
		"maxSteps=0;finalStep=toolChoice:none",
		"maxSteps=201;finalStep=toolChoice:none",
		"maxSteps=40;finalStep=",
		"finalStep=toolChoice:none",
	]) {
		assert.equal(
			parseLoopPolicyComponent(bad),
			null,
			`parse is fail-soft on invalid input: ${JSON.stringify(bad)}`,
		);
	}

	// ── componentsEqual ignores key insertion order ───────────────────────────
	assert.ok(
		componentsEqual({ x: "1", y: "2" }, { y: "2", x: "1" }),
		"componentsEqual is order-independent",
	);

	// ── Deterministic ids match the ledger scheme ─────────────────────────────
	assert.equal(traceBundleId(RUN), `${RUN}:bundle`, "trace bundle id");
	assert.deepEqual(
		traceReferenceEventIds(
			`${RUN}:0`,
			null,
			[`${RUN}:1`, `${RUN}:0`],
			"",
			undefined,
		),
		[`${RUN}:0`, `${RUN}:1`],
		"trace references keep first-seen real event ids",
	);
	assert.deepEqual(
		runEventIds(RUN),
		[`${RUN}:0`, `${RUN}:1`, `${RUN}:2`, `${RUN}:3`],
		"run event ids = seq 0..3",
	);
	assert.deepEqual(
		runEventIds(RUN, { terminalSequence: 2 }),
		[`${RUN}:0`, `${RUN}:1`, `${RUN}:2`],
		"recovery run event ids stop at the mirrored terminal seq",
	);
	assert.deepEqual(
		runEventIds(RUN, { emitConversationCreated: true }),
		[`${RUN}:conv-created`, `${RUN}:0`, `${RUN}:1`, `${RUN}:2`, `${RUN}:3`],
		"first-turn run includes conv-created",
	);
}

void main();
