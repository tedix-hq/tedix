import { CLOUDFLARE_AUTO_MODEL_REF } from "@tedix/api-contract/schemas/model-catalog";
import { ownModelGoneText } from "@tedix/api-contract/schemas/model-fallback";
import { canStartChatsOnOwnModel } from "@tedix/api-contract/schemas/model-catalog-projection";
import { ownChatDefaultRef } from "@tedix/api-contract/schemas/model-catalog-preferences";
import { getOrganizationChatModelPreferences } from "@tedix/db/queries/model-catalog";
import { ErrorCodes, createError } from "../../orpc";
import { chatWorkspaceId } from "../kernel/conversation-ids";
import { resolveKernelConversationOrigin } from "../kernel/conversation-origin";
import { deriveEmbodiedCapability } from "../kernel/tedi-availability";
import { errorMessage, predictAgentRunId } from "../kernel/runtime-shared";
import { getWorkstationCapableTediIds } from "@tedix/db/queries/workstation-readiness";
import { explicitDelegationNeedsEmbodiedSurface } from "./policy-normalization";
import {
	delegationWorkOrderApprovalRequestId,
	resolveKernelDelegateTarget,
} from "./run-reads-streams";
import type { BaseContext } from "../../context";
import type {
	MessageScope,
	ParsedHomeMessageInput,
} from "./message-input-checks";

export async function resolveMessageTargetRouting(
	context: BaseContext,
	input: ParsedHomeMessageInput,
	{ organizationId, runId }: MessageScope,
) {
	const delegateTarget = input.delegateToTediId
		? await resolveKernelDelegateTarget(context, {
				delegateToTediId: input.delegateToTediId,
				organizationId,
			})
		: null;
	// The model for this turn. A pick must be allowed here. A signed-in
	// person who picked nothing gets the chat default where the catalog
	// allows it; any other turn, or a catalog without it, keeps the model
	// it had. A tedi the person picked runs the same model when that tedi
	// may use it, and its own model otherwise or when the pick is Auto.
	// A task's run has its chat in a workspace. The tedi does it on its own
	// model, as the task page says, not on the person's chat default.
	const personChat =
		!(input.conversationId && chatWorkspaceId(input.conversationId)) &&
		context.authType === "user" &&
		resolveKernelConversationOrigin(context) === "human";
	let chatModelRef = input.modelRef;
	let requireOwnModel = false;
	let tediChatModelRef: string | undefined;
	if (input.modelRef || personChat) {
		const { buildModelCatalogProjection } =
			await import("../../../services/model-catalog-projection");
		const project = (tedi: typeof delegateTarget) =>
			buildModelCatalogProjection({
				db: context.db,
				env: context.env,
				organizationId,
				tedi,
				includeDenied: true,
			});
		const reads = Promise.all([
			project(null),
			personChat && delegateTarget ? project(delegateTarget) : null,
		]);
		const [catalog, tediCatalog] = await (input.modelRef
			? reads
			: reads.catch(async () => {
					// Tedix credits never stand in for the organization's own default.
					const ownDefault = ownChatDefaultRef(
						await getOrganizationChatModelPreferences(
							context.db,
							organizationId,
						),
					);
					if (ownDefault)
						throw createError(
							ErrorCodes.FORBIDDEN,
							ownModelGoneText(ownDefault),
						);
					return [null, null] as const;
				}));
		const ownDefault = catalog?.ownChatDefaultRef;
		// A person may still pick the same model where Tedix pays for it.
		requireOwnModel = Boolean(
			ownDefault &&
			(!input.modelRef ||
				(input.modelRef === ownDefault &&
					catalog?.models.some(
						(model) =>
							model.ref === ownDefault && canStartChatsOnOwnModel(model),
					))),
		);
		chatModelRef ??= catalog?.personChatModelRef ?? undefined;
		if (
			requireOwnModel &&
			!catalog?.models.some(
				(model) => model.ref === chatModelRef && canStartChatsOnOwnModel(model),
			)
		)
			throw createError(ErrorCodes.FORBIDDEN, ownModelGoneText(chatModelRef!));
		if (
			input.modelRef &&
			!catalog?.models.some(
				(model) => model.ref === input.modelRef && model.allowed,
			)
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Selected model is not available for this organization",
			);
		}
		// Auto on a picked tedi means the tedi's own model, as before.
		if (
			chatModelRef !== CLOUDFLARE_AUTO_MODEL_REF &&
			tediCatalog?.models.some(
				(model) => model.ref === chatModelRef && model.allowed,
			)
		)
			tediChatModelRef = chatModelRef;
		if (requireOwnModel && personChat && delegateTarget && !tediChatModelRef)
			throw createError(ErrorCodes.FORBIDDEN, ownModelGoneText(chatModelRef!));
	}
	// "Workstations over bodies" (decisions/workstations-over-bodies.md):
	// the workstation-attach path is gated on CAPABILITY, not body kind.
	// A target is workstation-capable when it carries a durable workstation
	// signal (a warm workstation_leases seat OR a configured coding repo).
	// A plain Agent-runtime tedi stays a raw delegation.
	// `isolateWorkstationWarm` is the lease-only sub-signal (NOT repoConfig):
	// it feeds the dispatch policy's no-spawn/wake low-risk gate for isolate
	// workstations, the isolate analogue of `runtimeStatus === "running"`.
	const targetCapability: {
		workstationCapable: boolean;
		isolateWorkstationWarm: boolean | null;
	} = delegateTarget
		? await (async () => {
				try {
					const capableIds = await getWorkstationCapableTediIds(
						context.db,
						organizationId,
					);
					const hasWorkstationLease = capableIds.has(delegateTarget.id);
					return {
						workstationCapable: deriveEmbodiedCapability({
							repoConfig: delegateTarget.repoConfig,
							hasWorkstationLease,
						}),
						isolateWorkstationWarm: hasWorkstationLease,
					};
				} catch (error) {
					// Fail-soft: fall back to signal-free derivation and UNKNOWN warm-state.
					console.warn(
						"[kernelRuntime] workstation-capability read failed; degrading to body/repo signal",
						errorMessage(error),
					);
					return {
						workstationCapable: deriveEmbodiedCapability({
							repoConfig: delegateTarget.repoConfig,
						}),
						isolateWorkstationWarm: null,
					};
				}
			})()
		: {
				workstationCapable: false,
				isolateWorkstationWarm: null,
			};
	const targetWorkstationCapable = targetCapability.workstationCapable;
	// Workstation attach is a function of (NEEDS × capability): an embodied tedi
	// whose ask doesn't need a body degrades to the raw isolate-delegate path.
	const explicitNeedsEmbodied = explicitDelegationNeedsEmbodiedSurface(
		input.metadata,
	);
	const workstationNeeded = targetWorkstationCapable && explicitNeedsEmbodied;
	// An embodied isolate routes through the WORKSTATION-ATTACH path (the
	// certified work-order + seat model) ONLY when the work needs the body;
	// otherwise it degrades to the native isolate-delegate path.
	const isolateDelegation = delegateTarget !== null && !workstationNeeded;
	const workstationAttach = Boolean(delegateTarget) && workstationNeeded;
	const pickedByPerson =
		isolateDelegation &&
		context.authType === "user" &&
		resolveKernelConversationOrigin(context) === "human";
	const userMessageId = `${runId}:input`;
	const assistantMessageId = `${runId}:assistant`;
	const delegateClientRequestId =
		isolateDelegation && input.delegateToTediId
			? `${runId}:delegate:${input.delegateToTediId}`
			: null;
	const childRunId =
		isolateDelegation && input.delegateToTediId && delegateClientRequestId
			? predictAgentRunId({
					clientRequestId: delegateClientRequestId,
					tediId: input.delegateToTediId,
				})
			: null;
	const approvalRequestId = workstationAttach
		? await delegationWorkOrderApprovalRequestId(runId)
		: null;
	return {
		delegateTarget,
		chatModelRef,
		requireOwnModel,
		tediChatModelRef,
		targetCapability,
		isolateDelegation,
		workstationAttach,
		pickedByPerson,
		userMessageId,
		assistantMessageId,
		delegateClientRequestId,
		childRunId,
		approvalRequestId,
	} as const;
}

export type MessageTargetRouting = Awaited<
	ReturnType<typeof resolveMessageTargetRouting>
>;
