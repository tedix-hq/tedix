/**
 * Structural guard for the facet-per-conversation judge turn.
 *
 * Every blind verification turn (`evidence:judge:*`) runs on its own Pi
 * facet. These assertions pin the invariants that make that safe: structural
 * blindness (tool-free Pi facet, per-conversation history) and the
 * parent-owned ledger. Judge model selection is covered in
 * `turn-model-selection.test.ts`.
 */
import assert from "node:assert/strict";
import { facetRunnerProbe, facetWorkflowTurnProbe } from "../test/tedi-do";
import * as runtimeWorker from "./index";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";

const JUDGE_IDENTITY = { provider: "azure-openai", model: "judge-model" };

// --- every blind verification turn routes to the judge facet ---
{
	const judged: Array<Record<string, unknown>> = [];
	const probe = facetWorkflowTurnProbe({
		fields: {
			async runJudgeFacetTurn(input: Record<string, unknown>) {
				probe.order.push("judge");
				judged.push(input);
				return {
					assistantText: "verdict: supported",
					turnError: null,
					modelIdentity: JUDGE_IDENTITY,
				};
			},
		},
	});
	const result = await probe.run({
		sessionKey: "evidence:judge:claim-1",
		userText: "Is the claim supported?",
	});
	assert.equal(probe.facetInputs.length, 0, "never the general tool facet");
	assert.equal(probe.prepared.length, 0, "no tool surface is prepared");
	assert.equal(
		judged[0]?.guardedUserText,
		wrapUntrustedInput("Is the claim supported?", "mcp"),
	);
	// Parent-owned ledger: the user append precedes the facet branch.
	assert.deepEqual(
		probe.order.map((entry) => entry.split(":")[0]),
		["append", "judge", "commit"],
	);
	assert.deepEqual(probe.commits[0]?.modelIdentity, JUDGE_IDENTITY);
	assert.deepEqual(result.modelIdentity, JUDGE_IDENTITY);
}

// --- the judge runner: the claim goes in unchanged, fail-soft errors ---
{
	const judge = {
		sessionKey: "evidence:judge:c",
		runId: "judge-run-c",
		guardedUserText: "claim",
		userTs: 1,
	};
	const first = facetRunnerProbe({ priorTurnCount: 0 });
	await first.agent.runJudgeFacetTurn(judge);
	const original = first.agent.runtimeAdmission().gate.claim(judge.runId);
	assert.equal(original.sessionKey, judge.sessionKey);
	assert.equal(original.principalId, "tedi-1");
	await assert.rejects(
		first.agent.runtimeAdmission().beginAcceptedTurn({
			runId: judge.runId,
			sessionKey: judge.sessionKey,
			principalId: "tedi-1",
			input: { ...judge, guardedUserText: "changed claim" },
			expectedGeneration: 1,
		}),
		/Unit accepted input changed/,
	);
	assert.equal(first.calls[1], "judge:claim");
	const later = facetRunnerProbe({ priorTurnCount: 2 });
	await later.agent.runJudgeFacetTurn(judge);
	assert.equal(later.calls[1], "judge:claim");
	const failed = facetRunnerProbe({ fail: true });
	assert.deepEqual(await failed.agent.runJudgeFacetTurn(judge), {
		assistantText: "",
		turnError: "facet evicted",
	});
}

// Worker entry export so ctx.exports resolves the facet class.
assert.equal(typeof runtimeWorker.JudgeSessionFacet, "function");
