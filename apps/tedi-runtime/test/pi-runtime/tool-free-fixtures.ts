import type { LanguageModelV3 } from "@ai-sdk/provider";
import { type JudgeParentPort } from "../../src/judge-session-facet";
import { type SynthesisParentPort } from "../../src/synthesis-session-facet";
import { type EvaluationAdmission } from "../../src/evaluation-context";
import {
	recordEvaluationEvidence,
	recordEvaluationOutcome,
} from "../../src/evaluation-evidence";
import type { FacetAdmissionResponse } from "../../src/pi-facet-admission";
export interface ToolFreeStats {
	requests: number;
	reservations: string[];
	receipts: string[];
	toolChoices: unknown[];
	tools: unknown[];
	prompts: unknown[];
}
export function toolFreeFixtureCustody(
	ctx: DurableObjectState,
): FacetAdmissionResponse {
	if (!ctx.storage.kv.get("tool-free:admission")) return { enabled: false };
	const objectId = ctx.id.toString();
	return {
		enabled: true,
		owner: { objectId, orgId: "tool-free-org", tediId: "tool-free-tedi" },
		parentGeneration: 1,
		principalId: "tool-free-tedi",
		custody: {
			objectId,
			parentPath: [],
			facetName: "tool-free-fixture",
			identityName: "tool-free-fixture",
		},
	};
}
export async function toolFreeStats(
	storage: DurableObjectStorage,
): Promise<ToolFreeStats> {
	return (
		(await storage.get<ToolFreeStats>("tool-free:stats")) ?? {
			requests: 0,
			reservations: [],
			receipts: [],
			toolChoices: [],
			tools: [],
			prompts: [],
		}
	);
}
export function toolFreeParent(
	storage: DurableObjectStorage,
): JudgeParentPort & SynthesisParentPort {
	return {
		recordEvaluationContext: async (input) => {
			await storage.put("evaluation:attempted-prompt", input.prompt);
			const pinned = await storage.get<{
				admission: EvaluationAdmission;
				text: string;
			}>("evaluation:pinned");
			const recorded = await recordEvaluationEvidence(input, {
				tediId: "tool-free-tedi",
				slug: "fixture",
				admitted: pinned?.admission,
				userText: pinned?.text,
				platform: {
					recordArtifact: async (artifact) => {
						if (await storage.get("evaluation:fail-artifact"))
							throw new Error("evaluation artifact unavailable");
						await storage.put("evaluation:artifact", artifact);
					},
					recordRuntimeEvent: async (event) => {
						if (await storage.get("evaluation:fail-event"))
							throw new Error("evaluation event unavailable");
						await storage.put("evaluation:event", event);
					},
				},
			});
			await storage.put(
				`evaluation-context:${input.runId}:${input.providerAttempt.attemptId}`,
				{
					...recorded,
					conversationId: `fixture:${input.sessionKey}`,
				},
			);
		},
		recordEvaluationModelReceipt: async (input) => {
			await recordEvaluationOutcome(input, {
				storage,
				tediId: "tool-free-tedi",
				platform: {
					recordRuntimeEvent: async (event) => {
						await storage.put("evaluation:receipt", event);
					},
				},
			});
			const failure = await storage.get<string>("evaluation:receipt-failure");
			if (failure === "hold") {
				await storage.put("evaluation:receipt-held", true);
				await new Promise<void>(() => {});
			}
			if (failure === "ack") {
				await storage.delete("evaluation:receipt-failure");
				throw new Error("503 service unavailable after durable receipt");
			}
		},
		assertChatTurnActive: async (runId) => {
			if (await storage.get("tool-free:cancel:" + runId))
				throw new Error("tool-free authority cancelled");
			if (!runId) throw new Error("tool-free run missing");
		},
		reservePiStep: async (input) => {
			const stats = await toolFreeStats(storage);
			if (!stats.reservations.includes(input.stepId))
				stats.reservations.push(input.stepId);
			await storage.put("tool-free:stats", stats);
		},
		recordPiStep: async (input) => {
			const stats = await toolFreeStats(storage);
			if (!stats.receipts.includes(input.stepId))
				stats.receipts.push(input.stepId);
			await storage.put("tool-free:stats", stats);
			if (await storage.get("tool-free:hold-budget-receipt")) {
				await storage.put("tool-free:budget-receipt-held", true);
				await new Promise<void>(() => {});
			}
		},
	};
}
export function toolFreeModel(
	storage: DurableObjectStorage,
	modelId: string,
): LanguageModelV3 {
	return {
		specificationVersion: "v3",
		provider: "fixture",
		modelId,
		supportedUrls: {},
		doGenerate: async () => {
			throw new Error("stream only");
		},
		doStream: async (options) => {
			const stats = await toolFreeStats(storage);
			stats.requests++;
			stats.toolChoices.push(options.toolChoice ?? null);
			stats.tools.push(options.tools ?? null);
			stats.prompts.push(JSON.parse(JSON.stringify(options.prompt)) as unknown);
			await storage.put("tool-free:stats", stats);
			if (await storage.get("tool-free:hold-sdk")) {
				await storage.put("tool-free:sdk-held", true);
				await new Promise<void>(() => {});
			}
			const latest = options.prompt
				.filter((message) => message.role === "user")
				.at(-1);
			const input =
				latest && typeof latest.content !== "string"
					? latest.content
							.filter((part) => part.type === "text")
							.map((part) => part.text)
							.join("")
					: "";
			return {
				stream: new ReadableStream({
					start(controller) {
						controller.enqueue({ type: "stream-start", warnings: [] });
						controller.enqueue({
							type: "response-metadata",
							id: "response:" + input,
						});
						controller.enqueue({ type: "text-start", id: "answer" });
						controller.enqueue({
							type: "text-delta",
							id: "answer",
							delta: modelId + ":" + input,
						});
						controller.enqueue({ type: "text-end", id: "answer" });
						controller.enqueue({
							type: "finish",
							finishReason: { unified: "stop", raw: "stop" },
							usage: {
								inputTokens: {
									total: 3,
									noCache: 3,
									cacheRead: 0,
									cacheWrite: 0,
								},
								outputTokens: { total: 2, text: 2, reasoning: 0 },
							},
						});
						controller.close();
					},
				}),
			};
		},
	};
}
