import type { EmbeddedUsageAttribution } from "@tedix/api-contract/schemas/embedded-usage-attribution";
import type { DelegationAuthorityEnvelope } from "@tedix/api-contract/schemas/kernel-delegation";
import type { TurnImagePart } from "@tedix/voice/stt";
import type { SessionMessage } from "agents/sessions";
import type { ToolSet } from "ai";
import type { ChatTurnParams } from "./chat-turn-input";
import { configuredRuntimeTools } from "./configured-tool-surface";
import type { ConversationTurnConfiguration } from "./conversation-facet-configuration";
import type { DelegationAuthorityMode } from "./delegation-authority";
import { describeFacetTools } from "./facet-tool-descriptors";
import { inferenceSource } from "./inference-guardrails";
import { generationForSurface, type ModelPolicySurface } from "./model-policy";
import { MAINTENANCE_PROMPT_CACHE_SURFACE } from "./prompt-cache";
import { REPOSITORY_FEEDBACK_WAIT_TOOL } from "./repository-feedback-wait";
import type { RuntimeFacetTurnsHost } from "./runtime-facet-turns";
import type { TurnTriggerKind } from "./turn-trigger";
import {
	type WorkflowImageRef,
	workflowImageUri,
} from "./workflow-image-handoff";

export interface ConversationFacetTurnInput {
	sessionKey: string;
	/** Member who started the turn; their credit cap applies to its model calls. */
	actingUserId?: string;
	guardedUserText: string;
	userTs: number;
	system: string;
	stableSystemPrefix?: string;
	runId: string;
	maxSteps: number | null;
	executionRestriction?: ChatTurnParams["executionRestriction"];
	tools: ToolSet;
	authorityEnvelope?: DelegationAuthorityEnvelope;
	authorityMode?: DelegationAuthorityMode;
	delegated?: boolean;
	delegationBudget?: ChatTurnParams["delegationBudget"];
	/** Vision-capable image attachments resolved by the parent (FAIL-SOFT
	 * empty on non-vision deployments) — carried through the facet boundary
	 * as UIMessage file parts. */
	images?: TurnImagePart[];
	/** Durable workflow images remain private references through Pi state. */
	imageRefs?: WorkflowImageRef[];
	/** Which migrated surface is running this turn (AE observability). */
	surface: "mcp" | "email";
	/** What started the turn, for budget-stop logs. */
	trigger?: TurnTriggerKind;
	/** Server-derived trigger class for AI Gateway cost attribution. */
	source?: string;
	/** Concrete Work Item behind this turn (kernel delegation / work-order
	 * dispatch). Threaded into `cf-aig-metadata` attribution so gateway cost
	 * rows carry a purpose-linked id instead of the `system:mcp` fallback,
	 * so run purpose stays recoverable. */
	workItemId?: string;
	/** Trusted skill-run id for gateway cost attribution only. */
	gatewayAttributionRunId?: string;
	/**
	 * Source notifications rebuild continuity from canonical Tedix state and
	 * must not replay the prior wake's derived Pi transcript.
	 */
	freshHistory?: boolean;
	durableSubmissionId?: string;
	/** Invocation-local deadline for a non-delegated workflow segment. */
	workflowDeadlineAt?: number;
	/**
	 * Which model-policy surface pays for this turn. Derived from the existing
	 * trusted-scheduler signal (`trustedInstructionOrigin === "cron"`), NOT from
	 * anything a tenant can set. Omitted → `"chat"` (interactive), which
	 * resolves exactly as before the per-surface refs existed.
	 */
	modelSurface?: Exclude<ModelPolicySurface, "synthesis">;
	/** Replaces the surface's model and generation for this turn only. */
	turnModel?: ChatTurnParams["turnModel"];
	/** The organization's own model this turn must stay on, with no Tedix credits left. */
	ownModelRef?: string;
}

export interface StreamingConversationFacetTurnInput {
	durableSubmissionId?: string;
	messengerMetadata?: Record<string, unknown>;
	originalUiMessage?: SessionMessage;
	regenerationOf?: string;
	sessionKey: string;
	userText: string;
	userTs: number;
	system: string;
	runId: string;
	maxSteps: number | null;
	tools: ToolSet;
	onDelta: (text: string) => void;
	/** Raw AI SDK chunk sink — the full frame taxonomy (tool/data/metadata)
	 * the Tedix OS replays through `processChunk`. Optional: text-only callers
	 * (voice) pass just `onDelta`. */
	onChunk?: (body: string) => void;
	/** Vision-capable image attachments resolved by the parent (FAIL-SOFT
	 * empty on non-vision deployments) — carried through the facet boundary
	 * as UIMessage file parts. */
	images?: TurnImagePart[];
	/** Server-derived trigger class for AI Gateway cost attribution. */
	source?: string;
	modelRefOverride?: string;
	maxOutputTokensOverride?: number;
	embeddedAttribution?: EmbeddedUsageAttribution;
	/** Explicit per-turn thinking effort, already checked at the edge against
	 * the chosen model's declared reasoning capability. */
	reasoningEffortOverride?: "none" | "low" | "medium" | "high";
}

type TurnConfigurationHost = Pick<
	RuntimeFacetTurnsHost,
	| "state"
	| "modelOverrideForSurface"
	| "observerDeploymentForTurn"
	| "runtimeConfigCache"
	| "tediAigMetadata"
>;

export function prepareConversationTurnConfiguration(
	host: TurnConfigurationHost,
	input: ConversationFacetTurnInput,
	effectiveTools: ToolSet,
	executionRestriction: ConversationTurnConfiguration["executionRestriction"],
): ConversationTurnConfiguration {
	const configuredTools = configuredRuntimeTools(
		effectiveTools,
		host.state.toolPolicy?.runtimeTools,
	);
	const toolDescriptors = describeFacetTools(configuredTools).filter(
		(tool) =>
			tool.name !== REPOSITORY_FEEDBACK_WAIT_TOOL ||
			Object.hasOwn(configuredTools, "open_computer"),
	);
	const source =
		input.source ?? inferenceSource(input.sessionKey, input.surface);
	const modelSurface = input.modelSurface ?? "chat";
	const surfaceModel = host.modelOverrideForSurface(modelSurface);
	const modelOverride = input.turnModel
		? { modelRef: input.turnModel.modelRef }
		: surfaceModel;
	// A turn model replaces the tedi's generation settings too, unless it
	// brings none and names the model the tedi would have used anyway.
	const ownGeneration =
		!input.turnModel ||
		(!input.turnModel.generation &&
			input.turnModel.modelRef === surfaceModel?.modelRef);
	// Adaptive routing is authority, not a property a model ref grants itself.
	// Ordinary chat, agent, and background turns use the platform default;
	// Model routing does not replace deterministic authority or Work admission.
	const adaptiveRouting = {
		surface: modelSurface,
		authority: input.authorityEnvelope ? "authority-sensitive" : "ordinary",
		reproducibility: input.ownModelRef ? "fixed-model-required" : "adaptive",
		sovereignty: "unconstrained",
	} as const;
	return {
		stopForApproval: true,
		executionRestriction: executionRestriction ?? null,
		delegationBudget: input.delegationBudget,
		delegated: input.delegated === true,
		observerModelRef:
			host.modelOverrideForSurface("observer")?.modelRef ?? null,
		observerDeployment: host
			.modelOverrideForSurface("observer")
			?.modelRef.startsWith("azure-openai/")
			? host.observerDeploymentForTurn()
			: null,
		generation: ownGeneration
			? generationForSurface(host.runtimeConfigCache.modelPolicy, modelSurface)
			: (input.turnModel?.generation ?? {}),
		adaptiveRouting,
		aigMetadata: {
			...host.tediAigMetadata(source, {
				runId: input.gatewayAttributionRunId ?? input.runId,
				sessionKey: input.sessionKey,
				...(input.workItemId ? { workItemId: input.workItemId } : {}),
				...(input.actingUserId ? { actingUserId: input.actingUserId } : {}),
			}),
			...(input.ownModelRef ? { requireOwn: true } : {}),
		},
		maxSteps: input.maxSteps,
		// Per-SURFACE model selection: a scheduled turn can run on
		// `cronModelRef` while the same tedi keeps `chatModelRef` for
		// interactive work. No cron ref set → identical to before.
		modelRef: input.ownModelRef ?? modelOverride?.modelRef ?? null,
		runId: input.runId,
		sessionKey: input.sessionKey,
		system: input.system,
		stableSystemPrefix:
			input.stableSystemPrefix ??
			(input.system.startsWith(host.state.systemPrompt)
				? host.state.systemPrompt
				: null),
		promptCacheSurface:
			input.surface === "mcp" && modelSurface === "cron"
				? MAINTENANCE_PROMPT_CACHE_SURFACE
				: input.surface,
		toolDescriptors,
	};
}

export function prepareStreamingTurnConfiguration(
	host: TurnConfigurationHost &
		Pick<RuntimeFacetTurnsHost, "modelOverrideForTurn">,
	input: StreamingConversationFacetTurnInput,
	toolDescriptors: ConversationTurnConfiguration["toolDescriptors"],
	source: string,
): ConversationTurnConfiguration {
	return {
		turnMetadata: input.messengerMetadata ?? null,
		observerModelRef:
			host.modelOverrideForSurface("observer")?.modelRef ?? null,
		observerDeployment: host
			.modelOverrideForSurface("observer")
			?.modelRef.startsWith("azure-openai/")
			? host.observerDeploymentForTurn()
			: null,
		adaptiveRouting: null,
		generation: generationForSurface(
			host.runtimeConfigCache.modelPolicy,
			"chat",
		),
		aigMetadata: {
			...host.tediAigMetadata(source, {
				runId: input.runId,
				sessionKey: input.sessionKey,
			}),
			embeddedAttribution: input.embeddedAttribution,
		},
		maxSteps: input.maxSteps,
		maxOutputTokens: input.maxOutputTokensOverride,
		// The facet applies short-turn defaults against its admitted catalog.
		reasoning: input.reasoningEffortOverride ?? null,
		modelRef:
			input.modelRefOverride ?? host.modelOverrideForTurn()?.modelRef ?? null,
		runId: input.runId,
		sessionKey: input.sessionKey,
		system: input.system,
		toolDescriptors,
	};
}

export function withConversationImageRefs(
	message: SessionMessage | undefined,
	imageRefs: WorkflowImageRef[],
): SessionMessage | undefined {
	let imageIndex = 0;
	return message
		? {
				...message,
				parts: message.parts.map((part) => {
					if (
						part.type !== "file" ||
						typeof part.mediaType !== "string" ||
						!part.mediaType.startsWith("image/")
					)
						return part;
					const ref = imageRefs[imageIndex++];
					if (!ref)
						throw new Error(
							"Authored UI image has no immutable native image reference",
						);
					return { ...part, url: workflowImageUri(ref) };
				}),
			}
		: undefined;
}
