import {
	toolFreeFixtureCustody,
	toolFreeModel,
	toolFreeParent,
	toolFreeStats,
} from "./tool-free-fixtures";
import type { JudgeParentPort } from "../../src/judge-facet-turn";
import { JudgeSessionFacet } from "../../src/judge-session-facet";
import type { SynthesisParentPort } from "../../src/synthesis-facet-turn";
import { SynthesisSessionFacet } from "../../src/synthesis-session-facet";
import {
	evaluationSystem,
	evaluationSessionKey,
	type EvaluationAdmission,
} from "../../src/evaluation-prompts";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
export class PiJudgeFixture extends JudgeSessionFacet {
	protected override async facetAdmissionCustody(
		_runId: string,
		_sessionKey: string,
	): Promise<import("../../src/pi-facet-admission").FacetAdmissionResponse> {
		return toolFreeFixtureCustody(this.ctx);
	}
	protected async parent(): Promise<JudgeParentPort> {
		return toolFreeParent(this.ctx.storage);
	}
	protected selected() {
		return {
			model: toolFreeModel(this.ctx.storage, "judge-model"),
			identity: { provider: "workers-ai" as const, model: "@cf/judge-model" },
		};
	}
	async turn(runId: string, text = runId) {
		await this.configureJudgeTurn({
			runId,
			sessionKey: "fixture",
			system: "Blind judge fixture",
			aigMetadata: { orgId: "tool-free-org", tediId: "tool-free-tedi" },
		});
		return await this.runJudgeTurn({ text });
	}
	async alteredInput(runId: string, text: string) {
		try {
			await this.turn(runId, text);
			return "unexpected success";
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	}
	async inspectToolFree() {
		const conversation = await this.nativeConversation();
		return JSON.stringify({
			stats: await toolFreeStats(this.ctx.storage),
			conversationId: conversation.id,
			history: await this.historyMessages(),
		});
	}
}
export class PiSynthesisFixture extends SynthesisSessionFacet {
	async prepareEvaluation(runId: string) {
		const agents = "Keep customer information private.";
		const admission: EvaluationAdmission = {
			policy: "isolated-evaluation-v1",
			reviewedAgentsSha256: await sha256Hex(agents),
			agents,
			workflowRunId: "workflow-1",
			skillId: "skill-1",
			skillRevision: 3,
			workflowSourceSha256: "a".repeat(64),
			workItemId: "work-1",
			workAttemptId: "attempt-1",
			executionEpoch: 0,
		};
		const text = "Judge only this blinded input.";
		await this.ctx.storage.put("evaluation:pinned", { admission, text });
		await this.configureSynthesisTurn({
			runId,
			sessionKey: evaluationSessionKey(runId),
			system: evaluationSystem(admission),
			evaluation: admission,
			modelRef: "workers-ai/@cf/synthesis-model",
			aigMetadata: { orgId: "tool-free-org", tediId: "tool-free-tedi" },
		});
		return text;
	}
	async evaluation(runId: string, failure?: "event") {
		const text = await this.prepareEvaluation(runId);
		if (failure) await this.ctx.storage.put("evaluation:fail-event", true);
		let error: string | null = null;
		try {
			await this.runSynthesisTurn({ text: wrapUntrustedInput(text, "mcp") });
		} catch (caught) {
			error = String(caught);
		}
		return JSON.stringify({
			error,
			attemptedPrompt: await this.ctx.storage.get(
				"evaluation:attempted-prompt",
			),
			stats: await toolFreeStats(this.ctx.storage),
			artifact: await this.ctx.storage.get<{ content: string }>(
				"evaluation:artifact",
			),
			event: await this.ctx.storage.get("evaluation:event"),
			receipt: await this.ctx.storage.get("evaluation:receipt"),
		});
	}
	protected override async facetAdmissionCustody(
		_runId: string,
		_sessionKey: string,
	): Promise<import("../../src/pi-facet-admission").FacetAdmissionResponse> {
		return toolFreeFixtureCustody(this.ctx);
	}
	protected async parent(): Promise<SynthesisParentPort> {
		return toolFreeParent(this.ctx.storage);
	}
	protected selected() {
		return {
			model: toolFreeModel(this.ctx.storage, "synthesis-model"),
			identity: {
				provider: "workers-ai" as const,
				model: "@cf/synthesis-model",
			},
		};
	}
	async turn(runId: string, text = runId) {
		await this.configureSynthesisTurn({
			runId,
			sessionKey: "fixture",
			system: "Tool-free synthesis fixture",
			modelRef: "workers-ai/@cf/synthesis-model",
			aigMetadata: { orgId: "tool-free-org", tediId: "tool-free-tedi" },
		});
		return await this.runSynthesisTurn({ text });
	}
	async alteredInput(runId: string, text: string) {
		try {
			await this.turn(runId, text);
			return "unexpected success";
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	}
	async inspectToolFree() {
		const conversation = await this.nativeConversation();
		return JSON.stringify({
			stats: await toolFreeStats(this.ctx.storage),
			conversationId: conversation.id,
			history: await this.historyMessages(),
		});
	}
}
