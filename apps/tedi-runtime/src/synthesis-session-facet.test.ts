import assert from "node:assert/strict";
import { facetRunnerProbe, facetWorkflowTurnProbe } from "../test/tedi-do";
import * as runtimeWorker from "./index";
import type { EvaluationAdmission } from "./evaluation-prompts";
import { AGENT_RUNTIME_PROMPT } from "./runtime-tool-guidance";

// Synthesis routes BEFORE general MCP/tool preparation in the workflow.
{
	const synthesized: Array<Record<string, unknown>> = [];
	const probe = facetWorkflowTurnProbe({
		fields: {
			async runSynthesisFacetTurn(input: Record<string, unknown>) {
				synthesized.push(input);
				return {
					assistantText: "summary",
					turnError: null,
					usage: { totalTokens: 4 },
					modelIdentity: { provider: "example", model: "small-review" },
				};
			},
		},
	});
	const reply = await probe.run({ sessionKey: "workflow:synth:report" });
	assert.deepEqual(reply.modelIdentity, {
		provider: "example",
		model: "small-review",
	});
	assert.equal(probe.prepared.length, 0, "synthesis skips MCP setup");
	assert.equal(probe.facetInputs.length, 0);
	assert.deepEqual(probe.commits[0]?.facetUsage, { totalTokens: 4 });
	assert.deepEqual(
		probe.commits[0]?.modelIdentity,
		reply.modelIdentity,
		"the settled receipt must retain the selected model for idempotent redelivery",
	);
	assert.equal(synthesized.length, 1, "workflow synthesis runs its facet");
}

// Adapter-visible empty output keeps the existing workflow failure guard.
{
	const probe = facetWorkflowTurnProbe({
		fields: {
			runSynthesisFacetTurn: async () => ({
				assistantText: "",
				turnError: null,
				modelIdentity: { provider: "fixture", model: "judge" },
			}),
		},
	});
	await assert.rejects(
		probe.run({ sessionKey: "workflow:synth:evaluation:empty" }),
		/empty_assistant_message/,
	);
	assert.equal(probe.commits.length, 0);
}

// One run gets one isolated synthesis facet, even if a producer reuses its
// session key.
{
	const probe = facetRunnerProbe();
	for (const runId of ["run-a", "run-b", "run-a"]) {
		await probe.agent.runSynthesisFacetTurn({
			sessionKey: "workflow:synth:report",
			guardedUserText: "Summarize.",
			runId,
		});
	}
	const [a, b, again] = probe.facetNames;
	assert.notEqual(a, b);
	assert.equal(a, again);
}

{
	const probe = facetRunnerProbe({
		fields: {
			modelOverrideForSurface: (surface: string) =>
				surface === "synthesis"
					? { modelRef: "azure-openai/gpt-6-luna" }
					: { modelRef: "azure-openai/gpt-6-astra" },
		},
	});
	const reply = await probe.agent.runSynthesisFacetTurn({
		sessionKey: "workflow:synth:review",
		guardedUserText: "Review the lane.",
		runId: "review-run",
	});
	assert.equal(probe.configs[0]?.modelRef, "azure-openai/gpt-6-luna");
	assert.deepEqual(reply.modelIdentity, {
		provider: "workers-ai",
		model: "judge-model",
	});
}

// ctx.exports must expose the facet class.
assert.equal(typeof runtimeWorker.SynthesisSessionFacet, "function");

{
	const evaluation: EvaluationAdmission = {
		policy: "isolated-evaluation-v1",
		reviewedAgentsSha256: "a".repeat(64),
		workflowRunId: "workflow-1",
		workItemId: "work-1",
		workAttemptId: "attempt-1",
		skillId: "skill-1",
		skillRevision: 3,
		workflowSourceSha256: "b".repeat(64),
		executionEpoch: 0,
		agents: "Preserve organization privacy and approvals.",
	};
	const forbidden = () => {
		throw new Error("Hidden context producer was called");
	};
	const admissions: unknown[] = [];
	const workflow = facetWorkflowTurnProbe({
		fields: {
			cognitiveAddenda: forbidden,
			async runSynthesisFacetTurn(input: Record<string, unknown>) {
				admissions.push(input.evaluation);
				return {
					assistantText: "evaluation",
					turnError: null,
					modelIdentity: { provider: "fixture", model: "judge" },
				};
			},
		},
	});
	await workflow.run({ sessionKey: "ordinary-requested-session", evaluation });
	assert.equal(workflow.prepared.length, 0);
	assert.equal(workflow.facetInputs.length, 0);
	assert.deepEqual(admissions, [evaluation]);
	const parent = facetRunnerProbe({
		fields: {
			state: {
				tediId: "tedi-1",
				orgId: "org-1",
				slug: "fixture",
				systemPrompt: "SECRET HELD-OUT LABEL",
			},
			cognitiveAddenda: forbidden,
		},
	});
	await parent.agent.runSynthesisFacetTurn({
		sessionKey: "workflow:synth:evaluation:run-1",
		runId: "run-1",
		guardedUserText: "blinded input",
		evaluation,
	});
	const system = String(parent.configs[0]?.system);
	assert.ok(system.includes(evaluation.agents));
	assert.ok(system.includes(AGENT_RUNTIME_PROMPT));
	assert.ok(!system.includes("SECRET HELD-OUT LABEL"));
	assert.match(parent.facetNames[0]!, /^eval_[a-f0-9]{64}$/);
}
