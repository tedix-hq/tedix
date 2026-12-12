import { coreQueryDb } from "@tedix/db/core-store/scope";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { CLOUDFLARE_AUTO_MODEL_REF } from "@tedix/api-contract/schemas/model-catalog";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { admitPersonalRequest } from "../../../services/personal-request-authority";
import {
	getKernelRuntimeRun,
	getKernelRuntimeRunOrganizationId,
} from "@tedix/db/queries/kernel-runtime-runs";
import { requireUnrestrictedModelEgress } from "../../../services/unrouted-model-egress";
import { createVoiceBilling } from "../../../services/voice-billing";
import { isLocalDemoProject } from "@tedix/auth/local-demo";
import { captureHomeKernelRequest } from "../../../kernel/request-home-source";
import {
	workstationDispatchIdentity,
	inspectWorkstationDispatchAdmission,
} from "../kernel/workstation-dispatch";
import { resolveHomeAttachments } from "./attachment-storage";
import {
	AUTHZ,
	callerCanReadWorkItems,
	userHoldsPermission,
} from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { withServiceAuth } from "../../orpc-forwarded-identity";
import { decideAutonomousAction } from "@tedix/api-contract/utils/delegation-autonomy-policy";
import {
	PLATFORM_DEFAULT_AUTONOMY,
	resolveApprovalTtlHours,
} from "@tedix/api-contract/utils/kernel-write-approval";
import { directDelegationRisk } from "./direct-delegation-risk";
import {
	authorizeVerifiedAgentBrief,
	recordAgentBriefAudit,
} from "./agent-brief-policy";
import { recordDelegationFyi } from "@tedix/db/queries/work-items/delegation-autonomy";
import {
	type ExecutionRequirement,
	ExecutionRequirementSchema,
} from "@tedix/api-contract/schemas/execution-evidence";
import type {
	HomePlan,
	HomeRun,
} from "@tedix/api-contract/schemas/kernel-runtime";
import {
	KERNEL_DELEGATE_ENQUEUE_BUDGET_MS,
	createDelegationWorkItem,
	homeRequestingPerson,
} from "../kernel/delegation-work-item";
import { directDelegationDispatchContent } from "../kernel/delegation-dispatch-staleness";
import {
	KERNEL_RUNTIME_BACKEND,
	ensureHomeConversationAccess,
	existingRunStartedCause,
	insertKernelRuntimeEvent,
	persistKernelTurnStart,
	recordHomeDelegationDispatchFailure,
} from "../kernel/run-store";
import { normalizeHomeRunRecord } from "../kernel/run-store-normalization";
import { recordDetachedKernelFailure } from "../kernel/detached-turn-failure";
import {
	type KernelTurnWorkResult,
	runKernelTurnWork,
} from "../kernel/turn-work";
import { type KernelTurnWorkInput } from "../kernel/turn-work-context";
import { REPO_COMMIT_WRITE_KIND } from "@tedix/api-contract/schemas/repo-commit-write";
import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime";
import { type VoiceSttEnv, resolveVoiceMessageContent } from "@tedix/voice/stt";
import { buildDelegationWorkOrder } from "../kernel/delegation-work-order";
import { classifyWorkstationDispatch } from "../kernel/dispatch-policy";
import {
	defaultHomeConversationIdForCaller,
	resolveKernelConversationOrigin,
} from "../kernel/conversation-origin";
import { deriveEmbodiedCapability } from "../kernel/tedi-capabilities";
import {
	ensureWorkstationAttachApprovalRequest,
	recordWorkstationAttachKernelTraceBundle,
	workstationAttachWorkOrder,
} from "../kernel/workstation-attach";
import {
	errorMessage,
	homeRunProgress,
	nonNullRecord,
	nowIso,
	offsetIso,
	predictAgentRunId,
	resolveOrganizationId,
	stringFromPayload,
	withTimeout,
} from "../kernel/runtime-shared";
import { generateAndPersistHomeConversationTitle } from "../kernel/conversation-title";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { resolveApprovalRequest } from "@tedix/db/queries/approvals";
import { getWorkstationCapableTediIds } from "@tedix/db/queries/workstation-readiness";
import { homeRuntimeEventId } from "@tedix/api-contract/utils/runtime-events";
import {
	claimKernelExecutionPolicy,
	kernelRunStatusToSubmissionOutcome,
	settleKernelSubmission,
} from "../../../kernel/runtime-submission-bridge";
import { unresolvedSkillReferences } from "../kernel/context-assembly";
import { kernelPlanAssistantContent } from "../kernel/plan-dispatch";
import { verificationRequirementLines } from "../kernel/delegated-stop";
import {
	EXPLICIT_DELEGATION_ACK,
	homeNarrationMetadata,
} from "../kernel/home-narration";
import {
	KernelDelegateRunnerOutput,
	activeTranscribeAudio,
	authed,
	buildKernelCorrectionSignal,
	detectOperatorSlashCommand,
	explicitDelegationNeedsEmbodiedSurface,
	kernelDelegateRunner,
	kernelRuntimeOs,
	normalizeMessageAttachments,
	operatorSlashCommandRefusal,
	readOrgGovernancePolicy,
	readSessionWriteAllowlist,
	remainingKernelTurnBudgetMs,
} from "./policy-normalization";
import {
	delegationWorkOrderApprovalRequestId,
	ensureKernelHarnessStampOnResult,
	resolveKernelDelegateTarget,
} from "./run-reads-streams";
import { buildKernelTurnWorkDeps } from "./turn-delegation";
import { runWorkstationWorkOrderDispatch } from "./workstation-dispatch";
import {
	proposeCodemodeExecuteImpl,
	proposeRepoCommitImpl,
} from "./codemode-repo-proposals";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";

export const enqueueMessageRoute = authed.enqueueMessage
	.use(AUTHZ.homeUse)
	.handler(async ({ context, input }) => {
		const enqueueStartedAtMs = Date.now();
		if (
			(input.delegateToTediId || input.executionPolicy !== "normal") &&
			context.authType === "user" &&
			!userHoldsPermission(context, "tedis:update")
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Worker dispatch and execution policy require tedis:update",
			);
		}
		if (
			input.delegateToTediId &&
			(context.env as CloudflareEnv & { TEDIX_LOCAL_DEMO_ENABLED?: string })
				.TEDIX_LOCAL_DEMO_ENABLED === "true" &&
			isLocalDemoProject(context.env.DESCOPE_PROJECT_ID)
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"This local installation does not run tedis. Send a Home message without delegateToTediId to draft or use local tools, or use Tedix Cloud for delegated worker tasks. Nothing was dispatched.",
			);
		}
		// Schema allows empty content so attachment-only sends (voice notes
		// record "" typed text) pass; a message still needs SOMETHING to act on.
		if (!input.content.trim() && !input.attachments?.length) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Message content or attachment required",
			);
		}
		// An operator slash command is a command the caller expected to RUN, not
		// prose for the planner. Routed as a message it becomes an objective and
		// mints a work item from the command text — which is how a `/retry <id>`
		// typed at the wrong surface created a bogus item titled after the
		// command (plus pasted terminal context) while the item it named stayed
		// blocked. Refuse it here so every text surface fails the same way
		// instead of each client registry drifting on its own.
		const operatorCommand = detectOperatorSlashCommand(input.content);
		if (operatorCommand) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				operatorSlashCommandRefusal(operatorCommand),
			);
		}
		const organizationId = resolveOrganizationId(context, input.organizationId);
		// An absent conversationId is caller-scoped, NOT the operator's durable
		// `home:main` thread — see defaultHomeConversationIdForCaller.
		const conversationId =
			input.conversationId ?? defaultHomeConversationIdForCaller(context);
		// The access check gates everything below; the independent reads it
		// guards start with it so they cost no extra round trip, and their
		// results are used only once access is granted.
		const access = ensureHomeConversationAccess(context, {
			conversationId,
			organizationId,
			required: "edit",
		});
		// The skill reference check starts alongside the access check so it
		// costs no extra round trip of wall time.
		const ingressContextReads = unresolvedSkillReferences(
			context.db,
			organizationId,
			input.content,
		);
		ingressContextReads.catch(() => undefined);
		await access;
		if (input.executionPolicy === "observe_only" && input.delegateToTediId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"observe_only turns cannot explicitly delegate",
			);
		}
		if (input.executionPolicy === "observe_only" && input.attachments?.length) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"observe_only turns cannot include attachments",
			);
		}
		const runId = input.idempotencyKey ?? crypto.randomUUID();
		// The key becomes a global run id. Later writes address the run by id
		// alone, so a key another organization's run already holds is refused.
		if (input.idempotencyKey) {
			const holder = await getKernelRuntimeRunOrganizationId(context.db, runId);
			if (holder && holder !== organizationId)
				throw createError(
					ErrorCodes.CONFLICT,
					"idempotencyKey is already in use; choose a different key",
				);
		}
		const kernelRequestId = await captureHomeKernelRequest(context, {
			organizationId,
			runId,
			conversationId,
			checks: input.requestAcceptanceChecks,
		});
		// A `/skill <slug>` reference that resolves to nothing would produce an
		// ordinary turn with a visible affordance that silently did nothing, and
		// bill an LLM call for it. Refuse HERE, after authorization, naming the
		// slug — the operator fixes a typo instead of wondering why the skill was
		// ignored. Reads nothing when the message references no skills.
		// (Planning re-checks the same predicate as the backstop for a skill
		// archived between this call and the turn; see the unresolved notice in
		// `serializeRetrievedSkills`.)
		const unresolvedSkills = await ingressContextReads;
		if (unresolvedSkills.length > 0) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`${unresolvedSkills.map((slug) => `"/skill ${slug}"`).join(", ")} did not resolve to a usable skill, so this message was NOT sent. A referenced skill must exist in this organization, be readable here (org-level and not private to one tedi), and be active, proven, or crystallized — a draft, stale, or archived skill cannot steer a turn. Remove the reference or correct the slug.`,
			);
		}
		const createdAt = nowIso();
		const assistantAt = offsetIso(createdAt, 1);
		const completedAt = offsetIso(createdAt, 2);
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
		const personChat =
			context.authType === "user" &&
			resolveKernelConversationOrigin(context) === "human";
		let chatModelRef = input.modelRef;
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
			// A default the catalog cannot answer for never fails the turn.
			const [catalog, tediCatalog] = await (input.modelRef
				? reads
				: reads.catch(() => [null, null] as const));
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
			chatModelRef ??= catalog?.personChatModelRef ?? undefined;
			// Auto on a picked tedi means the tedi's own model, as before.
			if (
				chatModelRef !== CLOUDFLARE_AUTO_MODEL_REF &&
				tediCatalog?.models.some(
					(model) => model.ref === chatModelRef && model.allowed,
				)
			)
				tediChatModelRef = chatModelRef;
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
		// Reads the turn needs before its first write, none depending on another
		// or on the claim below: governance policy (approval TTL, fan-out cap),
		// the session write allowlist, and the replay probe for this turn's
		// `run.started`. Started here so they overlap the claim, transcription
		// and planning; awaited once where they are consumed. The two policy
		// reads never reject; the replay probe's outcome is captured so a reject
		// surfaces at its original site (inside the persist try/catch) instead
		// of as an unhandled rejection while the claim settles.
		const ingressReads = Promise.all([
			readOrgGovernancePolicy(context, organizationId),
			readSessionWriteAllowlist(context, { organizationId, conversationId }),
			existingRunStartedCause(context, {
				organizationId,
				conversationId,
				runId,
				messageId: userMessageId,
			}).then(
				(value) => ({ ok: true as const, value }),
				(error: unknown) => ({ ok: false as const, error }),
			),
		]);
		let claimedSubmission;
		try {
			claimedSubmission = await claimKernelExecutionPolicy(context.db, {
				runId,
				organizationId,
				conversationId,
				idempotencyKey: input.idempotencyKey,
				delegatedTediId: input.delegateToTediId,
				executionPolicy: input.executionPolicy,
			});
		} catch {
			throw createError(
				ErrorCodes.CONFLICT,
				"This idempotency key is already bound to a different Home execution policy or identity",
			);
		}
		const metadata: Record<string, unknown> = {
			...nonNullRecord(input.metadata),
		};
		// Only this route decides whether a person picked the tedi; see the
		// delegate dispatch below.
		delete metadata.pickedByPerson;
		const startOfferedWorkflow =
			context.authType !== "user" ||
			userHoldsPermission(context, "tedis:update")
				? input.startOfferedWorkflow
				: undefined;
		if (input.attachments?.some((a) => a.type === "audio"))
			await requireUnrestrictedModelEgress(
				coreQueryDb(context.env),
				organizationId,
				"Speech transcription",
			);
		const { content: turnContent, voiceTranscript } =
			await resolveVoiceMessageContent({
				env: context.env as unknown as VoiceSttEnv,
				content: input.content,
				attachments: input.attachments,
				logContext: "kernelRuntime.enqueueMessage",
				transcribe: activeTranscribeAudio,
				gatewayMetadata: { orgId: organizationId, source: "voice-stt" },
				billing: input.attachments?.some((a) => a.type === "audio")
					? createVoiceBilling({
							env: context.env,
							organizationId,
							userId:
								context.authType === "user" ? context.user?.sub : undefined,
							source: "kernel",
						})
					: undefined,
			});
		const attachments = normalizeMessageAttachments(input.attachments);
		// Validate private handles before persisting a turn; bytes stay in R2.
		await resolveHomeAttachments(
			context.env.TEDI_R2_BUCKET,
			organizationId,
			attachments,
		);
		const turnMetadata = voiceTranscript
			? {
					...metadata,
					voiceTranscript,
				}
			: metadata;
		const kernelCorrection = await buildKernelCorrectionSignal(context, {
			createdAt,
			metadata,
			organizationId,
		});
		// A plan across several tedis is never built from the wording of the
		// message. Every Home message goes to Home's model as written.
		const homePlan = null as HomePlan | null;
		// Governance policy: read once per turn for the org (fail-soft — null
		// when no active policy pack exists). Used for approval TTL and fan-out
		// cap; defaults apply when absent.
		const [governancePolicy, sessionWriteAllowlist, priorCauseRead] =
			await ingressReads;
		// Kernel turns are persisted BEFORE the kernel runs and the kernel work
		// is registered with `context.waitUntil` (see `turnWork` below): a
		// caller that disconnects mid-kernel (e.g. an MCP client's inner
		// timeout) must not cancel the route decision or lose the turn.
		const kernelEligible = !input.delegateToTediId && !homePlan;
		const requestedDelegationWorkItemId = input.delegateToTediId
			? stringFromPayload(metadata.workItemId)
			: undefined;
		const requestedWorkItem = requestedDelegationWorkItemId
			? await getWorkItemById(
					context.db,
					requestedDelegationWorkItemId,
					organizationId,
				)
			: null;
		// A message a signed-in person types to a tedi they picked is dispatched
		// as written: its wording is never rated here. Each tool call the tedi
		// then makes keeps its own approval gates. A delegation named by another
		// caller (an agent, a job) is rated by its linked Work; without one,
		// standing consent up to medium risk lets it run, while human-reserved
		// actions and classes the organization asks for still stop here.
		// Without an explicit policy the platform default applies; an
		// organization that opted out has none, so the brief needs a person.
		const delegationAutonomy =
			governancePolicy?.autonomy ??
			(governancePolicy?.platformAutonomy === false
				? undefined
				: PLATFORM_DEFAULT_AUTONOMY);
		if (
			input.delegateToTediId &&
			!pickedByPerson &&
			!workstationAttach &&
			!(
				delegationAutonomy &&
				decideAutonomousAction({
					policy: delegationAutonomy,
					risk: directDelegationRisk(
						requestedDelegationWorkItemId,
						requestedWorkItem?.riskLevel,
					),
					content: turnContent,
					classId: "delegation:embodied",
				}).autoApprove
			)
		) {
			// An organization can let its owner's verified agent session brief its
			// own tedis directly (off by default). The brief is audited; the tedi's
			// writes keep their own approvals.
			const risk = directDelegationRisk(
				requestedDelegationWorkItemId,
				requestedWorkItem?.riskLevel,
			);
			const actingUserId = await authorizeVerifiedAgentBrief(context, {
				organizationId,
				content: turnContent,
				risk,
			});
			if (!actingUserId)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"This delegation requires a human approval. Submit this task through Home without delegateToTediId so Home can prepare its approval card. Nothing was dispatched.",
				);
			await recordAgentBriefAudit(context, {
				organizationId,
				runId,
				actingUserId,
				tediId: input.delegateToTediId,
				tediSlug: delegateTarget?.slug,
				workItemId: requestedDelegationWorkItemId,
				risk,
				content: turnContent,
			});
		}
		// Org standing consent can replace the human click for non-critical work.
		// Certification and runtime dispatch checks remain independent of consent.
		const dispatchPolicy = workstationAttach
			? classifyWorkstationDispatch({
					autonomy: governancePolicy?.autonomy,
					content: turnContent,
					explicitHumanDelegation: Boolean(input.delegateToTediId),
					hasActingUser: Boolean(context.descopeUserId ?? context.user?.sub),
					runtimeRunning:
						delegateTarget?.runtimeStatus === "running"
							? true
							: delegateTarget?.runtimeStatus
								? false
								: null,
					// A warm workstation_leases seat means dispatch attaches to an
					// already-available workstation (no spawn/wake), so it is eligible
					// for the low-risk auto path. `null` means an unknown/failed lease
					// read and fails closed to approval.
					isolateWorkstationWarm: targetCapability.isolateWorkstationWarm,
					// The kernel only runs when there is NO explicit delegation, and
					// workstationAttach requires one — so a kernel route risk never
					// exists on this path (was `kernelResult?.route?.risk ?? null`,
					// which was always null here).
					routeRisk: null,
					workItemRisk: requestedWorkItem?.riskLevel,
				})
			: null;
		const autoApprovedAttach = dispatchPolicy?.autoDispatch === true;
		const workstationDispatchNow = autoApprovedAttach;
		const workstationIdentity =
			workstationAttach && delegateTarget
				? workstationDispatchIdentity({
						homeRunId: runId,
						target: delegateTarget,
					})
				: null;
		const workstationChildRunId = workstationIdentity?.deliveryKey ?? null;
		if (workstationIdentity && requestedDelegationWorkItemId)
			await inspectWorkstationDispatchAdmission(context, {
				organizationId,
				workItemId: requestedDelegationWorkItemId,
				targetTediId: delegateTarget!.id,
				runtimeRunId: workstationIdentity.runtimeRunId,
				now: createdAt,
			});
		const requestedExecutionRequirement = requestedWorkItem
			? ExecutionRequirementSchema.safeParse(
					requestedWorkItem.metadata?.executionRequirement,
				)
			: null;
		const directExecutionRequirement: ExecutionRequirement = workstationAttach
			? requestedExecutionRequirement?.success &&
				requestedExecutionRequirement.data.surface === "workstation"
				? requestedExecutionRequirement.data
				: {
						surface: "workstation",
						requiredCapabilities: ["process"],
						fallbackSurface: null,
						prohibitedSurfaces: [],
						satisfiable: true,
						reason:
							"the operator explicitly requested an interactive workstation attachment",
					}
			: {
					surface: "native",
					requiredCapabilities: [],
					fallbackSurface: "workstation",
					prohibitedSurfaces: [],
					satisfiable: true,
					reason:
						"the operator explicitly selected the Agent-runtime delegation surface",
				};
		// Work-Item auto-tracking (HYBRID, step 1): eager-create + claim the
		// Work Item for a DIRECT delegation, keyed to the child run id. Only the
		// direct isolate-delegate branch — the plan path (homePlan != null) is
		// owned by approvePlanAssignments, which the `!homePlan` guard separates
		// from this. Auto-created tracking is fail-soft; an explicit canonical
		// item request is checked below and fails closed before dispatch.
		const isAgentRunEndedNotice =
			context.authType === "service-binding" && metadata.agentRunEnded === true;
		const delegationWorkItemId =
			input.delegateToTediId &&
			!isAgentRunEndedNotice &&
			!homePlan &&
			(isolateDelegation ? childRunId : workstationChildRunId)
				? await createDelegationWorkItem(context, {
						autonomyClass: governancePolicy?.autonomy
							? "delegation:embodied"
							: undefined,
						assigneeTediId: input.delegateToTediId,
						childRunId: (isolateDelegation
							? childRunId
							: workstationIdentity?.runtimeRunId)!,
						content: turnContent,
						conversationId,
						createdAt,
						executionRequirement: directExecutionRequirement,
						homeRunId: runId,
						organizationId,
						objectiveId: stringFromPayload(metadata.objectiveId),
						// The person who picked the tedi sent this exact request, so
						// sensitive wording does not stop the Work from starting.
						...(pickedByPerson
							? {
									riskApprovedBy: await homeRequestingPerson(
										context,
										organizationId,
									),
								}
							: {}),
						workItemId: requestedDelegationWorkItemId,
					})
				: null;
		if (requestedDelegationWorkItemId && !delegationWorkItemId) {
			throw createError(
				ErrorCodes.CONFLICT,
				`Work Item ${requestedDelegationWorkItemId} is unavailable for this delegation`,
			);
		}
		const runtimeMetadata = {
			source: "kernelRuntime.enqueueMessage",
			subject: "home",
			executionPolicy: input.executionPolicy,
			executionRequirement: directExecutionRequirement,
			// Step 2 — linkage: stamp the Work Item id so reconcile can resolve it
			// from the run/runtime metadata fast path (fallback = sourceIntentId).
			...(delegationWorkItemId
				? {
						workItemId: delegationWorkItemId,
					}
				: {}),
			delegation: workstationAttach
				? "workstation_attach"
				: input.delegateToTediId
					? "explicit"
					: homePlan
						? "planned"
						: "none",
			childRunId,
			homePlanId: homePlan?.id,
			...(workstationAttach && autoApprovedAttach
				? {
						dispatch: workstationDispatchNow
							? "certified-workstation-attach-initiated"
							: "certified-workstation-attach-pending",
					}
				: {}),
			...metadata,
			...(kernelCorrection
				? {
						kernelCorrection,
					}
				: {}),
		};
		const directDelegationWorkOrder =
			isolateDelegation && input.delegateToTediId
				? buildDelegationWorkOrder({
						route: {
							routeKind: "delegate_tedi",
							rationale: "Operator-directed delegation",
							risk: "low",
							confidence: 1,
							effortClass: "embodied",
							answer: null,
							targetTediId: input.delegateToTediId,
							targetTediLabel: delegateTarget?.slug ?? "the selected tedi",
							targetActivityId: null,
							plannedToolIds: [],
							toolIntent: null,
							workflowHint: null,
							clarifyingQuestion: null,
							evidenceExpectation: null,
						},
						card: null,
						userContent: turnContent,
						executionRequirement: directExecutionRequirement,
						verifyCommand: input.verifyCommand ?? null,
						// `tedix ask --require-code-proof` rides in as turn metadata; it
						// is the coding signal for the coding tool guidance.
						requiredProofKind:
							metadata.requiredProofKind === "code" ? "code" : null,
					})
				: null;
		const delegationWorkOrderBase =
			workstationAttach && input.delegateToTediId && approvalRequestId
				? workstationAttachWorkOrder({
						approvalRequestId,
						content: turnContent,
						delegateToTediId: input.delegateToTediId,
						runId,
						workItemId: delegationWorkItemId,
						verifyCommand: input.verifyCommand ?? null,
						executionRequirement: directExecutionRequirement,
					})
				: directDelegationWorkOrder;
		// Auto-approved attachments land in the SAME state the human-approve path
		// produces (resolveDelegationWorkOrder): work order waiting certified
		// dispatch, run queued.
		const delegationWorkOrder = delegationWorkOrderBase
			? autoApprovedAttach
				? {
						...delegationWorkOrderBase,
						status: "approved_waiting_certified_dispatch",
					}
				: delegationWorkOrderBase
			: null;
		const initialRunStatus = workstationAttach
			? autoApprovedAttach
				? "queued"
				: "requires_approval"
			: input.delegateToTediId
				? "queued"
				: kernelEligible
					? // Persisted before the kernel runs; patched to "completed" (with
						// kernelRoute/kernelEvidence) by the protected kernel work below.
						"running"
					: "completed";
		// Operator-directed delegation (`input.delegateToTediId` set) never runs
		// the kernel route planner (`kernelEligible = !delegateToTediId`), and the
		// only route writer-back is gated `WHERE status="running"` — but a directed
		// run is `queued`, so its `kernelRoute` would stay null forever and the Tedix OS
		// rail decision chip would never render. Synthesize the route the operator's
		// explicit choice implies (full-confidence delegate, `source:"explicit"`).
		// MUST stay gated on `delegateToTediId`: the shared insert below is also hit
		// by kernel-eligible `running` turns (route written later) and
		// `homePlan`/`completed` turns (no route) — an unconditional stamp would
		// forge a route on those.
		const directedKernelRoute = input.delegateToTediId
			? {
					routeKind: "delegate_tedi",
					source: "explicit",
					confidence: 1,
					risk: "low",
					rationale: "Operator-directed delegation",
				}
			: null;
		// Shared run-row metadata; `kernelRoute`/`kernelEvidence` are added at the
		// use sites (null at insert time, kernel results in the completion
		// patch).
		const promptTokenBudget = metadata.promptTokenBudget;
		const rankingBudgetMs = metadata.rankingBudgetMs;
		await admitPersonalRequest(context, {
			organizationId,
			runId,
			conversationId,
			createdAt,
		});
		const runRowMetadata = {
			source: "kernelRuntime.enqueueMessage",
			...(kernelRequestId ? { kernelRequestId } : {}),
			...(typeof promptTokenBudget === "number" &&
			Number.isFinite(promptTokenBudget)
				? { promptTokenBudget }
				: {}),
			...(typeof rankingBudgetMs === "number" &&
			Number.isFinite(rankingBudgetMs)
				? { rankingBudgetMs }
				: {}),
			contentLength: turnContent.length,
			attachmentCount: attachments?.length ?? 0,
			idempotencyKey: runId,
			executionPolicy: input.executionPolicy,
			approvalRequestId,
			childConversationId: isolateDelegation ? "agent:main:main" : null,
			childRunId,
			...(pickedByPerson ? { pickedByPerson } : {}),
			// The model the picked tedi answers on; a retry reads it from here.
			...(pickedByPerson && tediChatModelRef
				? { modelRef: tediChatModelRef }
				: {}),
			...(delegationWorkItemId
				? {
						workItemId: delegationWorkItemId,
					}
				: {}),
			delegatedTediId: input.delegateToTediId ?? null,
			delegationWorkOrder,
			homePlan,
			homeDispatchPolicy: dispatchPolicy,
			...(kernelCorrection
				? {
						kernelCorrection,
					}
				: {}),
			// Re-drive stamp: the request-context input needed to RE-RUN this
			// routing turn if the org KernelDO is evicted before it routes (the
			// inline turn is wrap-or-lose). reconcileStaleSubmissions →
			// decideKernelRedrive reads this to re-schedule runPlannerStep for a
			// provably pre-side-effect crash. EXCLUDES runRowMetadata itself (no
			// recursion); runRowMetadata is reconstructed from the row at re-drive.
			redriveInput: {
				startOfferedWorkflow,
				executionPolicy: input.executionPolicy,
				attachments,
				organizationId,
				conversationId,
				runId,
				userMessageId,
				assistantMessageId,
				content: turnContent,
				...(chatModelRef ? { modelRef: chatModelRef } : {}),
				descopeUserId: context.descopeUserId ?? context.user?.sub,
				...(context.externalAgentPrincipalId
					? { externalAgentPrincipalId: context.externalAgentPrincipalId }
					: {}),
				createdAt,
				assistantAt,
				completedAt,
				approvalRequestId,
				delegationWorkOrder,
				homePlan,
				runtimeMetadata,
				governancePolicy,
				sessionWriteAllowlist,
			},
		};
		{
			if (!priorCauseRead.ok) throw priorCauseRead.error;
			const priorCause = priorCauseRead.value;
			// `message.received`, its cause-bound `run.started`, the run row and
			// the conversation-index bump land in ONE D1 batch; the submission
			// ledger admit reuses the claim above. Event order and ids are the
			// ones the former sequential inserts produced.
			const opened = await persistKernelTurnStart(context, {
				priorCause,
				submission: claimedSubmission,
				events: [
					{
						organizationId,
						kind: "message.received",
						conversationId,
						runId,
						messageId: userMessageId,
						delegatedTediId: input.delegateToTediId,
						childRunId: childRunId ?? undefined,
						payload: {
							role: "user",
							content: turnContent,
							attachments,
							channel: "home",
							metadata: turnMetadata,
						},
						runtimeMetadata,
						createdAt,
					},
					{
						organizationId,
						kind: "run.started",
						conversationId,
						runId,
						messageId: userMessageId,
						delegatedTediId: input.delegateToTediId,
						childRunId: childRunId ?? undefined,
						payload: {
							status: workstationAttach
								? autoApprovedAttach
									? "queued"
									: "requires_approval"
								: input.delegateToTediId
									? "queued"
									: "needs_delegation",
							inputMessageId: userMessageId,
						},
						runtimeMetadata,
						createdAt,
					},
				],
				run: {
					id: runId,
					organizationId,
					conversationId,
					status: initialRunStatus,
					inputMessageId: userMessageId,
					outputMessageId: assistantMessageId,
					delegatedTediId: input.delegateToTediId,
					childRunId: childRunId ?? undefined,
					childConversationId: isolateDelegation ? "agent:main:main" : null,
					progress: homeRunProgress({
						eventCount: 0,
						status: initialRunStatus,
					}),
					metadata: {
						...runRowMetadata,
						kernelRoute: directedKernelRoute,
						kernelEvidence: null,
					},
					runtimeMetadata,
					startedAt: createdAt,
					completedAt:
						input.delegateToTediId || workstationAttach || kernelEligible
							? null
							: completedAt,
					createdAt,
					updatedAt:
						input.delegateToTediId || workstationAttach || kernelEligible
							? createdAt
							: completedAt,
				},
			});
			// Routing retries share a run key. Only the first durable receipt may
			// schedule inference; a simultaneous tap observes the same run.
			if (
				typeof input.metadata?.retriedFromRunId === "string" &&
				!opened.inserted
			) {
				const existing = await getKernelRuntimeRun(context.db, {
					id: runId,
					organizationId,
				});
				if (!existing)
					throw createError(
						ErrorCodes.CONFLICT,
						"Retry run is not available yet",
					);
				const run = normalizeHomeRunRecord(existing);
				return {
					idempotencyKey: runId,
					conversationId,
					status:
						run.status === "running"
							? ("queued" as const)
							: run.status === "canceled"
								? ("failed" as const)
								: run.status,
					run,
				};
			}
			if (kernelCorrection) {
				await insertKernelRuntimeEvent(context, {
					id: homeRuntimeEventId({
						organizationId,
						kind: "decision.recorded",
						conversationId,
						runId,
						suffix: "kernel-route-correction",
					}),
					organizationId,
					kind: "decision.recorded",
					conversationId,
					runId,
					payload: kernelCorrection,
					runtimeMetadata: {
						source: "kernelRuntime.enqueueMessage",
						signal: "kernel.route_corrected",
						priorRunId: kernelCorrection.priorRunId,
						priorRunFound: kernelCorrection.priorRunFound,
					},
					createdAt,
				});
			}
			if (
				workstationAttach &&
				input.delegateToTediId &&
				approvalRequestId &&
				delegationWorkOrder
			) {
				await ensureWorkstationAttachApprovalRequest(context, {
					approvalRequestId,
					content: turnContent,
					conversationId,
					createdAt,
					delegateToTediId: input.delegateToTediId,
					organizationId,
					runId,
					workOrder: delegationWorkOrder,
					ttlHours: resolveApprovalTtlHours(governancePolicy),
				});
				if (autoApprovedAttach) {
					// Policy auto-approval: the approval ROW is still created above
					// (full audit trail), then resolved by the dispatch policy instead
					// of a human click. Only updates while status="pending", so an
					// already-resolved (idempotent re-enqueue) approval is untouched.
					await resolveApprovalRequest(context.db, approvalRequestId, {
						status: "approved",
						resolvedBy: "home-dispatch-policy",
						resolution: `auto-approved (low risk): ${dispatchPolicy?.reasons.join("; ") ?? "policy conditions met"}`,
					});
				}
			}
		}

		// ── Certified workstation adapter dispatch for the policy
		// auto-approved attachment (low-risk classification).
		// Mirrors the isolate delegate-dispatch pattern below: background via
		// waitUntil when available (the receipt stays fast and a disconnecting
		// caller cannot cancel delivery), else await. Failure is recorded by
		// the dispatch module through the shared dispatch-failure path; success
		// stamps childRunId + runtimeMetadata.dispatch="workstation-dispatched"
		// so run-set reconciliation supervises the child to completion.
		if (
			workstationDispatchNow &&
			input.delegateToTediId &&
			delegationWorkOrder
		) {
			const dispatchWork = runWorkstationWorkOrderDispatch(context, {
				content: turnContent,
				conversationId,
				delegateToTediId: input.delegateToTediId,
				existingMetadata: {
					...runRowMetadata,
					kernelRoute: directedKernelRoute,
					kernelEvidence: null,
				},
				existingRuntimeMetadata: runtimeMetadata,
				organizationId,
				runId,
				trigger: "policy-auto-approval",
				userMessageId,
				workItemId: delegationWorkItemId,
				workOrder: delegationWorkOrder,
			})
				.then(async (result) => {
					if (governancePolicy?.autonomy && delegationWorkItemId)
						await recordDelegationFyi(context.db, {
							orgId: organizationId,
							workItemId: delegationWorkItemId,
							at: nowIso(),
							fyi: {
								classId: "delegation:embodied",
								homeRunId: runId,
								childRunId: result.childRunId,
								tediId: input.delegateToTediId!,
								tediName: delegateTarget?.slug ?? "tedi",
								task: turnContent,
								outcome: result.status,
							},
						});
					return result;
				})
				.catch((error) => {
					console.warn(
						"[kernelRuntime.enqueueMessage] workstation work order dispatch failed",
						errorMessage(error),
					);
					return null;
				});
			if (context.waitUntil) {
				context.waitUntil(dispatchWork);
			} else {
				await dispatchWork;
			}
		}

		// ── Kernel path (no delegation, no plan). The route decision, direct
		// read, completion patch, and transcript events live in
		// `runKernelTurnWork` (kernel/turn-work.ts) and run in ONE of two
		// mutually exclusive execution contexts per turn:
		//
		//   1. KernelDO:
		//      the org-scoped Durable Object runs the turn in ITS OWN execution
		//      context, so a caller that disconnects mid-kernel cannot cancel
		//      the route decision or lose the turn — no waitUntil grace limit.
		//   2. Inline (DO-error fallback): the promise is BOTH awaited
		//      (fast callers still get the synchronous answer) and registered
		//      with `waitUntil` so a disconnecting caller doesn't cancel it.
		//
		// Persist-first inserts above stay HERE in both cases — the turn input
		// carries runId/message ids, so the DO never double-inserts.
		if (kernelEligible) {
			const turnInput: KernelTurnWorkInput = {
				startOfferedWorkflow,
				executionPolicy: input.executionPolicy,
				attachments,
				modelRef: chatModelRef,
				modelRefIsDefault: Boolean(chatModelRef && !input.modelRef),
				organizationId,
				conversationId,
				// The edge runs the latest deployed version; hand it to the DO so a
				// continuously-active (never-hibernating) KernelDO self-restarts onto
				// current code instead of needing a rename migration.
				callerVersionId: (
					context.env as {
						CF_VERSION_METADATA?: {
							id?: string;
						};
					}
				).CF_VERSION_METADATA?.id,
				runId,
				userMessageId,
				assistantMessageId,
				content: turnContent,
				// Preserve the authenticated actor for org context and authority
				// assembly in the pure routing pass.
				descopeUserId: context.descopeUserId ?? context.user?.sub,
				canReadWorkItems: callerCanReadWorkItems(context),
				...(context.externalAgentPrincipalId
					? { externalAgentPrincipalId: context.externalAgentPrincipalId }
					: {}),
				createdAt,
				assistantAt,
				completedAt,
				approvalRequestId,
				delegationWorkOrder,
				homePlan,
				runRowMetadata,
				runtimeMetadata,
				governancePolicy,
				sessionWriteAllowlist,
			};
			let doTurn: Promise<KernelTurnWorkResult> | null = null;
			try {
				const stub = durableObjectStubByName(
					context.env.KERNEL,
					context.env,
					organizationId,
				);
				doTurn = Promise.resolve(stub.processTurn(turnInput)).then(
					(result) => result as unknown as KernelTurnWorkResult,
				);
			} catch (error) {
				// Synchronous DO failure (binding misconfig, idFromName/get throw)
				// falls back to today's inline behavior below.
				console.warn(
					"[kernelRuntime] kernel DO turn failed — falling back to inline turn work",
					errorMessage(error),
				);
			}
			if (doTurn) {
				// Hybrid soft-deadline response contract: race the DO turn against the soft deadline
				// ONCE. The settled-union shape makes the pre/post-deadline error
				// distinction structural:
				//
				//   - "result" before the deadline → return it verbatim (fast
				//     turns unchanged).
				//   - "error" before the deadline → fall through to the inline
				//     path (today's fail-soft retry; the turn body is idempotent
				//     across the seam: deterministic event ids +
				//     onConflictDoNothing inserts + conditional running→terminal
				//     completion patch).
				//   - "deadline" → return the ack below and NEVER reach the
				//     inline path again: the DO keeps running the turn in its own
				//     execution context (live-proven detachment), so a LATE error
				//     terminalizes a still-running run without an inline re-run:
				//     the turn may have partially completed under the DO.
				//     The caller already has the run id to poll.
				type KernelTurnOutcome =
					| {
							kind: "result";
							result: KernelTurnWorkResult;
					  }
					| {
							kind: "error";
							error: unknown;
					  }
					| {
							kind: "deadline";
					  };
				const settled: Promise<KernelTurnOutcome> = doTurn.then(
					(result) => ({
						kind: "result" as const,
						result,
					}),
					(error) => ({
						kind: "error" as const,
						error,
					}),
				);
				let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
				const remainingBudgetMs = remainingKernelTurnBudgetMs(
					enqueueStartedAtMs,
					Date.now(),
				);
				const deadline = new Promise<KernelTurnOutcome>((resolve) => {
					deadlineTimer = setTimeout(
						() =>
							resolve({
								kind: "deadline",
							}),
						remainingBudgetMs,
					);
				});
				const outcome = await Promise.race([settled, deadline]);
				clearTimeout(deadlineTimer);
				// Non-blocking planner (kernel-do.ts KERNEL_ASYNC_DISPATCH_MARKER,
				// flag-gated default OFF): the async planner makes `processTurn` resolve
				// FAST with a sentinel meaning it scheduled the planner off the DO thread
				// instead of running it inline. Treat it exactly like the soft-deadline
				// ack — the run row is durable persist-first and the answer is polled via
				// task.id. The literal mirrors kernel-do's marker (kernel-do imports from
				// this file, so a value import back would be a cycle).
				const asyncDispatched =
					outcome.kind === "result" &&
					(outcome.result as Record<string, unknown>).kernelAsyncDispatched ===
						true;
				if (outcome.kind === "result" && !asyncDispatched) {
					return await ensureKernelHarnessStampOnResult(
						context,
						outcome.result,
					);
				}
				if (outcome.kind === "deadline" || asyncDispatched) {
					// Detach ONLY on the genuine soft-deadline: the async-dispatch sentinel
					// means `doTurn` already resolved (the planner runs in the DO alarm, not
					// in this promise), so there is nothing to dangle. On a real deadline a
					// late rejection must never surface as unhandled, and `waitUntil` keeps
					// the caller context from cancelling the in-flight RPC await.
					if (outcome.kind === "deadline") {
						const dangling = doTurn.then(
							() => undefined,
							() => recordDetachedKernelFailure(context, turnInput),
						);
						if (context.waitUntil) {
							context.waitUntil(dangling);
						}
					}
					// Ack built from the persist-first data already durable above:
					// the run row was inserted with status "running" and
					// kernelRoute/kernelEvidence null — the DO patches both when the
					// turn completes. The top-level contract status enum has no
					// "running" (queued | failed | needs_delegation |
					// requires_approval), so "queued" is the closest allowed value:
					// the turn is accepted and still executing under the DO.
					// `assistantMessage` is intentionally omitted (optional in
					// EnqueueHomeMessageOutputSchema; the missing-table error paths
					// already return without it) — the kernel's answer does not
					// exist yet. Callers recover the outcome via the MCP tasks
					// extension: the task linkage keys on `run.id` (apps/mcp
					// handler.ts `_emitTaskLinkage`), so the ack MUST carry the
					// real run id.
					return {
						idempotencyKey: runId,
						conversationId,
						status: "queued" as const,
						run: {
							id: runId,
							organizationId,
							conversationId,
							status: "running",
							inputMessageId: userMessageId,
							outputMessageId: assistantMessageId,
							delegatedTediId: null,
							childRunId: null,
							runtime: {
								backend: KERNEL_RUNTIME_BACKEND,
								externalId: runId,
								metadata: runtimeMetadata,
							},
							startedAt: createdAt,
							completedAt: null,
							createdAt,
							updatedAt: createdAt,
							metadata: {
								...runRowMetadata,
								kernelRoute: null,
								kernelEvidence: null,
							},
							progress: homeRunProgress({
								eventCount: 0,
								status: "running",
							}),
						} satisfies HomeRun,
						homePlan: undefined,
						assistantMessage: undefined,
						error: undefined,
					};
				}
				// Pre-deadline DO error → today's inline fail-soft path below.
				// (Explicit `error` guard: the `result && !asyncDispatched` and
				// `deadline || asyncDispatched` returns above leave only the error case,
				// but the asyncDispatched correlation is opaque to the narrower, so guard
				// the discriminant directly.)
				if (outcome.kind === "error") {
					console.warn(
						"[kernelRuntime] kernel DO turn failed — falling back to inline turn work",
						errorMessage(outcome.error),
					);
				}
			}
			const turnWork = runKernelTurnWork(
				buildKernelTurnWorkDeps(context),
				turnInput,
			);
			if (context.waitUntil) {
				context.waitUntil(
					turnWork.then(
						() => undefined,
						() => undefined,
					),
				);
			}
			return await ensureKernelHarnessStampOnResult(context, await turnWork);
		}
		let delegatedRun: KernelDelegateRunnerOutput | null =
			isolateDelegation && input.delegateToTediId && childRunId
				? {
						childConversationId: "agent:main:main",
						childRunId,
						status: "queued",
					}
				: null;
		if (
			isolateDelegation &&
			input.delegateToTediId &&
			delegateClientRequestId
		) {
			const delegatedTediId = input.delegateToTediId;
			// Step 6 — agent contract: when a Work Item tracks this delegation,
			// dispatch the work-item-aware content (the tedi OWNS Work Item {id},
			// must leave durable progress + a proof-backed disposition). Otherwise
			// fall back to the raw turn content. A tedi a person picked gets the
			// message as written; its context rides in the metadata below.
			const verifyCommand = input.verifyCommand?.trim() || null;
			const delegateDispatchContent = delegationWorkItemId
				? directDelegationDispatchContent({
						content: turnContent,
						delegateToTediId: delegatedTediId,
						homeRunId: runId,
						workItemId: delegationWorkItemId,
						verifyCommand,
						pickedByPerson,
					})
				: verifyCommand
					? [
							turnContent,
							"",
							...verificationRequirementLines(verifyCommand),
						].join("\n")
					: turnContent;
			const delegateWork = withTimeout(
				kernelDelegateRunner({
					context,
					childRunId: delegateClientRequestId,
					content: delegateDispatchContent,
					delegateToTediId: delegatedTediId,
					attachments,
					// A person signed in to Tedix OS chose this tedi for this
					// message. Agents, API keys and calls through the MCP gateway
					// are not a person picking a tedi in the chat.
					pickedByPerson,
					chatModelRef: tediChatModelRef,
					conversationNotice: isAgentRunEndedNotice,
					metadata: {
						...turnMetadata,
						source: "kernelRuntime.delegate",
						homeConversationId: conversationId,
						homeRunId: runId,
						homeMessageId: userMessageId,
						...(delegationWorkItemId
							? {
									workItemId: delegationWorkItemId,
								}
							: {}),
						executionSurface: directExecutionRequirement.surface,
					},
				}),
				KERNEL_DELEGATE_ENQUEUE_BUDGET_MS,
				"Home delegated child dispatch",
			)
				.then(async (result) => {
					if (governancePolicy?.autonomy && delegationWorkItemId) {
						try {
							await recordDelegationFyi(context.db, {
								orgId: organizationId,
								workItemId: delegationWorkItemId,
								at: nowIso(),
								fyi: {
									classId: "delegation:embodied",
									homeRunId: runId,
									childRunId: result.childRunId,
									tediId: delegatedTediId,
									tediName: delegateTarget?.slug ?? "tedi",
									task: turnContent,
									outcome: result.status,
								},
							});
						} catch (error) {
							console.warn(
								"[kernelRuntime] FYI write deferred to terminal reconciliation",
								{ exception: safeExceptionTopology(error) },
							);
						}
					}
					return result;
				})
				.catch((error) => {
					console.warn(
						"[kernelRuntime.enqueueMessage] delegated child dispatch failed",
						errorMessage(error),
					);
					return {
						childRunId:
							childRunId ??
							predictAgentRunId({
								clientRequestId: delegateClientRequestId,
								tediId: delegatedTediId,
							}),
						childConversationId: undefined,
						error: errorMessage(error),
						reason: undefined,
						status: "failed" as const,
					} satisfies KernelDelegateRunnerOutput;
				})
				.then(async (result) => {
					if (result.status === "failed") {
						await recordHomeDelegationDispatchFailure(context, {
							childConversationId: result.childConversationId,
							childRunId: result.childRunId,
							conversationId,
							delegatedTediId,
							error: result.error ?? "Delegated child dispatch failed",
							organizationId,
							// Propagate runtime_unavailable so the failure is
							// distinguishable from a generic dispatch failure and callers
							// know not to re-enqueue the same unreachable target.
							reason: result.reason,
							runId,
						});
					}
					return result;
				});
			// Settle the dispatch before answering. `delegateWork` resolves when
			// the child turn is ENQUEUED (async inject), not when it finishes, so
			// this await is bounded by KERNEL_DELEGATE_ENQUEUE_BUDGET_MS — the same
			// posture as every other kernelDelegateRunner call site. Deferring it to
			// waitUntil meant an isolate eviction (a deploy rollout)
			// took the inject, the ledger seed-writes AND the failure recorder with
			// it, while the operator was told the work had been delegated.
			delegatedRun = await delegateWork;
		}
		const delegationFailed = delegatedRun?.status === "failed";
		const outputStatus = delegationFailed
			? "failed"
			: workstationAttach
				? autoApprovedAttach
					? "queued"
					: "requires_approval"
				: input.delegateToTediId
					? "queued"
					: "needs_delegation";
		const hideDispatchAck = pickedByPerson && !delegationFailed;
		const assistantContent = delegationFailed
			? `I recorded this Home turn, but delegated execution failed: ${delegatedRun?.error ?? "unknown error"}`
			: workstationAttach
				? autoApprovedAttach
					? workstationDispatchNow
						? "Low-risk workstation attachment auto-approved and dispatched to the workstation-backed tedi — progress will stream into this work card."
						: "Low-risk workstation attachment: the dispatch policy auto-approved this workstation work order (explicit delegation to a running workstation adapter). It is queued for certified dispatch."
					: "I drafted a workstation attachment work order. It is not dispatched yet; the selected workstation adapter needs the certified attachment path with progress events, timeout semantics, and commit/ack."
				: input.delegateToTediId
					? hideDispatchAck
						? ""
						: EXPLICIT_DELEGATION_ACK
					: homePlan
						? kernelPlanAssistantContent(homePlan)
						: // Structurally unreachable: kernel-eligible turns (no
							// delegateToTediId, no homePlan) return above via the LLM
							// route. Deterministic honest fallback only — not a heuristic.
							"This turn was recorded in the Home thread.";
		const assistantEvent = await insertKernelRuntimeEvent(context, {
			organizationId,
			kind: "message.completed",
			conversationId,
			runId,
			messageId: assistantMessageId,
			delegatedTediId: input.delegateToTediId,
			childRunId:
				delegatedRun?.childRunId ??
				childRunId ??
				workstationChildRunId ??
				undefined,
			payload: {
				role: "assistant",
				content: assistantContent,
				channel: "home",
				metadata: {
					homeSubject: true,
					...(hideDispatchAck ? homeNarrationMetadata("delegation_ack") : {}),
					approvalRequestId,
					delegatedTediId: input.delegateToTediId ?? null,
					childConversationId: delegatedRun?.childConversationId ?? null,
					childRunId:
						delegatedRun?.childRunId ?? childRunId ?? workstationChildRunId,
					delegationError: delegatedRun?.error ?? null,
					delegationWorkOrder,
					homePlan,
				},
			},
			runtimeMetadata: {
				...runtimeMetadata,
				childConversationId: delegatedRun?.childConversationId,
				delegationStatus: delegatedRun?.status,
				delegationError: delegatedRun?.error,
				delegationWorkOrder,
				homePlanId: homePlan?.id,
			},
			createdAt: assistantAt,
		});
		if (homePlan) {
			await insertKernelRuntimeEvent(context, {
				organizationId,
				kind: "decision.recorded",
				conversationId,
				runId,
				messageId: assistantMessageId,
				payload: {
					status: "proposed",
					action: "home.plan.proposed",
					homePlan,
					attentionRoutes: homePlan.attentionRoutes,
				},
				runtimeMetadata: {
					...runtimeMetadata,
					homePlanId: homePlan.id,
					source: homePlan.source,
				},
				createdAt: offsetIso(createdAt, 1.5),
			});
		}
		const terminalEvent = await insertKernelRuntimeEvent(context, {
			organizationId,
			kind: delegationFailed
				? "run.failed"
				: workstationAttach
					? autoApprovedAttach
						? "approval.resolved"
						: "approval.requested"
					: "run.completed",
			conversationId,
			runId,
			messageId: assistantMessageId,
			delegatedTediId: input.delegateToTediId,
			childRunId:
				delegatedRun?.childRunId ??
				childRunId ??
				workstationChildRunId ??
				undefined,
			payload: {
				status: outputStatus,
				approvalRequestId,
				inputMessageId: userMessageId,
				outputMessageId: assistantMessageId,
				childConversationId: delegatedRun?.childConversationId ?? null,
				childRunId:
					delegatedRun?.childRunId ?? childRunId ?? workstationChildRunId,
				error: delegatedRun?.error ?? null,
				delegationWorkOrder,
				homePlan,
			},
			runtimeMetadata: {
				...runtimeMetadata,
				childConversationId: delegatedRun?.childConversationId,
				delegationStatus: delegatedRun?.status,
				delegationError: delegatedRun?.error,
				delegationWorkOrder,
				homePlanId: homePlan?.id,
			},
			createdAt: completedAt,
		});
		// Conversation auto-title: this branch (explicit delegateToTediId /
		// workstation attach / home-plan) bypasses runKernelTurnWork entirely
		// and settles its own terminal event above, so it must dispatch the
		// SAME title generation runKernelTurnWork's settle path does —
		// otherwise a conversation whose FIRST turn happens to delegate
		// (e.g. `tedix tedi <target> ask "..."`) could never title itself.
		// Skipped on delegationFailed (no productive exchange to summarize);
		// unconditional on approval status, mirroring turn-work.ts (a
		// requires_approval turn still gets a real first-exchange title).
		if (!delegationFailed) {
			const titleWork = generateAndPersistHomeConversationTitle(context, {
				organizationId,
				conversationId,
				runId,
				userContent: turnContent,
				assistantContent,
			});
			if (context.waitUntil) {
				context.waitUntil(titleWork);
			} else {
				await titleWork;
			}
		}
		if (workstationAttach && input.delegateToTediId && workstationChildRunId) {
			const traceWork = recordWorkstationAttachKernelTraceBundle(context, {
				approvalRequestId,
				assistantContent,
				assistantEvent,
				autoApprovedAttach,
				childRunId: workstationChildRunId,
				completedAt,
				conversationId,
				delegatedTediId: input.delegateToTediId,
				dispatchPolicy: dispatchPolicy
					? (dispatchPolicy as unknown as Record<string, unknown>)
					: null,
				organizationId,
				runId,
				startedAt: createdAt,
				terminalEvent,
				workItemId: delegationWorkItemId,
				workstationDispatchNow,
			});
			if (context.waitUntil) {
				context.waitUntil(traceWork);
			} else {
				await traceWork;
			}
		}

		// Durable submission ledger: settle the plan-path run exactly-once in-band.
		// Normal kernel turns settle in turn-work.ts; delegation/workstation runs
		// stay in-flight (queued/requires_approval) and are settled by reconciliation
		// or a later turn. Plan-producing turns complete immediately (status="completed"
		// or "failed") but were admitted by persistKernelTurnStart above and bypassed
		// turn-work entirely, leaving the submission stuck at "running" until the
		// kernel-do reconciliation sweep. settleKernelSubmission is idempotent
		// (exactly-once conditional UPDATE) so a late reconciliation sweep is safe.
		// Fail-soft: a ledger error MUST NOT break the turn.
		{
			const planRunStatus: TediRunStatus = delegationFailed
				? "failed"
				: workstationAttach || input.delegateToTediId
					? "queued"
					: "completed";
			const planSubmissionOutcome =
				kernelRunStatusToSubmissionOutcome(planRunStatus);
			if (planSubmissionOutcome) {
				const planSettle = settleKernelSubmission(context.db, {
					runId,
					organizationId,
					conversationId,
					outcome: planSubmissionOutcome,
				}).catch(() => {});
				if (context.waitUntil) {
					context.waitUntil(planSettle);
				} else {
					await planSettle;
				}
			}
		}
		const run: HomeRun = {
			id: runId,
			organizationId,
			conversationId,
			status: delegationFailed
				? "failed"
				: workstationAttach
					? autoApprovedAttach
						? "queued"
						: "requires_approval"
					: input.delegateToTediId
						? "queued"
						: "completed",
			inputMessageId: userMessageId,
			outputMessageId: assistantMessageId,
			delegatedTediId: input.delegateToTediId ?? null,
			childRunId:
				delegatedRun?.childRunId ?? childRunId ?? workstationChildRunId,
			runtime: {
				backend: KERNEL_RUNTIME_BACKEND,
				externalId: runId,
				metadata: {
					...runtimeMetadata,
					childConversationId: delegatedRun?.childConversationId,
					delegationStatus: delegatedRun?.status,
					delegationError: delegatedRun?.error,
					delegationWorkOrder,
					homePlanId: homePlan?.id,
					...(delegationWorkItemId
						? {
								workItemId: delegationWorkItemId,
							}
						: {}),
				},
			},
			startedAt: createdAt,
			completedAt: workstationAttach ? null : completedAt,
			createdAt,
			updatedAt: workstationAttach ? assistantAt : completedAt,
			metadata: {
				source: "kernelRuntime.enqueueMessage",
				contentLength: turnContent.length,
				attachmentCount: input.attachments?.length ?? 0,
				idempotencyKey: runId,
				approvalRequestId,
				childConversationId: delegatedRun?.childConversationId,
				delegationStatus: delegatedRun?.status,
				delegationError: delegatedRun?.error,
				delegationWorkOrder,
				...(delegationWorkItemId
					? {
							workItemId: delegationWorkItemId,
						}
					: {}),
				homePlan,
				// Kernel-eligible turns returned above — delegation/plan paths
				// never produce a kernel route.
				kernelRoute: null,
				kernelEvidence: null,
				homeDispatchPolicy: dispatchPolicy,
			},
			progress: homeRunProgress({
				eventCount: 0,
				status: delegationFailed
					? "failed"
					: workstationAttach
						? autoApprovedAttach
							? "queued"
							: "requires_approval"
						: input.delegateToTediId
							? "queued"
							: "completed",
			}),
		};
		return {
			idempotencyKey: runId,
			conversationId,
			status: outputStatus,
			run,
			homePlan: homePlan ?? undefined,
			assistantMessage: {
				id: assistantMessageId,
				organizationId,
				conversationId,
				runId,
				role: "assistant",
				status: "completed",
				content: assistantContent,
				runtime: assistantEvent.runtime,
				createdAt: assistantEvent.createdAt,
				startedAt: assistantEvent.createdAt,
				completedAt: run.completedAt,
				metadata: assistantEvent.payload,
			},
			error: delegatedRun?.error,
		};
	});

export const startGoalLoopRoute = authed.startGoalLoop
	.use(AUTHZ.tedisWrite)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		if (input.evaluator === "work_items" && !input.objectiveId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"objectiveId is required when evaluator is 'work_items'",
			);
		}
		const instance = await context.env.KERNEL_GOAL_LOOP_WORKFLOW.create({
			params: {
				organizationId,
				content: input.content,
				condition: input.condition,
				maxTurns: input.maxTurns,
				budgetUsd: input.budgetUsd,
				evaluator: input.evaluator,
				objectiveId: input.objectiveId,
				conversationId: input.conversationId,
			},
		});
		return {
			workflowId: instance.id,
		};
	});

export const proposeRepoCommitRoute = kernelRuntimeOs.proposeRepoCommit
	.use(withServiceAuth)
	.handler(async ({ input, context }) => {
		return proposeRepoCommitImpl(context, input);
	});

export const proposeCodemodeExecuteRoute =
	kernelRuntimeOs.proposeCodemodeExecute
		.use(withServiceAuth)
		.handler(async ({ input, context }) => {
			return proposeCodemodeExecuteImpl(context, input);
		});

export const getRepoCommitApprovalStatusRoute =
	kernelRuntimeOs.getRepoCommitApprovalStatus
		.use(withServiceAuth)
		.handler(async ({ input, context }) => {
			const row = await getApprovalRequestById(
				context.db,
				input.approvalRequestId,
			);
			if (
				!row ||
				row.tediId !== input.tediId ||
				(row.payload as Record<string, unknown> | null)?.kind !==
					REPO_COMMIT_WRITE_KIND
			) {
				throw createError(ErrorCodes.NOT_FOUND, "Approval request not found");
			}
			return {
				status: row.status,
				resolution: row.resolution,
			};
		});
