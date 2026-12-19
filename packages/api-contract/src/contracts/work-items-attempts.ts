import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import {
	ApplyRepositoryCandidateInputSchema,
	InitializeRepositoryCandidateInputSchema,
	RepositoryCandidateInputSchema,
	RepositoryCandidatePublicationResultSchema,
	RepositoryCandidateResultSchema,
	SealRepositoryCandidateInputSchema,
	SubmitRepositoryCandidateInputSchema,
} from "../schemas/repository-candidate";
import {
	issueAttemptProviderCredentialInputSchema,
	issueAttemptProviderCredentialResultSchema,
} from "../schemas/runner-provider-io";
import {
	ListAgentRunsInputSchema,
	ListAgentRunsResultSchema,
	TellPersonAboutAgentRunInputSchema,
	TellPersonAboutAgentRunResultSchema,
} from "../schemas/work-agent-runs";
import { WorkItemIdOrPrefixSchema } from "../schemas/work-item-id";
import { WorkAttemptRunnerSampleSchema } from "../schemas/work-agent-sessions";
import {
	AppendWorkAttemptStepsInputSchema,
	AppendWorkAttemptStepsResultSchema,
	CopySettledWorkAttemptStepsInputSchema,
	CopySettledWorkAttemptStepsResultSchema,
	ListWorkAttemptStepsInputSchema,
	ListWorkAttemptStepsResultSchema,
	ReportWorkAttemptRepositoryInspectionInputSchema,
	SendWorkAttemptMessageInputSchema,
	StopWorkAttemptInputSchema,
	WorkAttemptMessageSchema,
} from "../schemas/work-attempt-steps";
import {
	ListWorkItemAttemptsInputSchema,
	ListWorkItemAttemptsResultSchema,
} from "../schemas/work-item-detail";
import {
	WorkAttemptCloseoutResultSchema,
	WorkItemSchema,
} from "../schemas/work-item-record";
import { WorkItemReviewPolicySchema } from "../schemas/work-item-verification";
import {
	ResolvedWorkEvidenceSchema,
	WorkEvidenceKindSchema,
	WorkEvidencePreviewSchema,
	WorkEvidenceUriSchema,
} from "@tedix/api-contract/schemas/work-evidence";
import { WorkAdmissionRejectionSchema } from "@tedix/api-contract/schemas/work-readiness";
import {
	PauseWorkAttemptInputSchema,
	ResumeWorkAttemptInputSchema,
	WorkAttemptCompletionSchema,
	WorkAttemptPauseResultSchema,
	WorkAttemptRepositoryLifecycleSchema,
	WorkAttemptRepositoryReadRequestSchema,
	WorkAttemptRepositoryReadResultSchema,
	WorkAttemptRepositoryRequestSchema,
	WorkAttemptRepositorySchema,
	WorkAttemptSchema,
	WorkAttemptSettlementSchema,
	WorkRepositoryReviewInputSchema,
	WorkRepositoryReviewResultSchema,
} from "@tedix/api-contract/schemas/work-attempts";
import { WorkEventSchema } from "@tedix/api-contract/schemas/work-activity";
import { WorkFactoryProjectionCursorSchema } from "@tedix/api-contract/schemas/work-factory-projections";
import {
	WorkWaitInputSchema,
	WorkWaitResultSchema,
} from "../schemas/work-wait";
import {
	OpenAttemptWorkstationPreviewResultSchema,
	RevokeAttemptWorkstationPreviewResultSchema,
} from "../schemas/workstation-preview";
import {
	RepositoryInspectionRequestSchema,
	RepositoryInspectionResultSchema,
} from "../schemas/workstation-repository-inspection";
import { oc } from "@orpc/contract";
import * as z from "zod";

// Runners send large settlement and start metadata (over 256 keys); bounding it
// rejected every runner Attempt on 16 Dec (Work 879a0c3f). Keep it unbounded
// until 1b3652d7 measures real runner payloads.
const JsonRecordSchema = z.record(z.string(), z.unknown());

export const workItemAttemptsProcedures = {
	startAttempt: oc
		.route({
			mcp: {
				tool: "start_work_attempt",
				kind: "write",
				renameFrom: "start_work_item_attempt",
				nameScopes: { start_work_attempt: "mcp:work" },
			},
			method: "POST",
			path: "/{id}/attempts",
			summary: "Start Work Item attempt",
		})
		.errors({
			CONFLICT: {
				message: "Work Item was not admitted",
				data: WorkAdmissionRejectionSchema.optional().describe(
					"Present when admission was evaluated and rejected; absent for a plain concurrency conflict.",
				),
			},
		})
		.input(
			z.object({
				id: z.uuid(),
				runId: z.string().max(2_000).optional(),
				metadata: JsonRecordSchema.optional(),
				repository: WorkAttemptRepositoryRequestSchema.optional().describe(
					"Opt in to one isolated Cloudflare Artifacts repository for this Attempt.",
				),
			}),
		)
		.output(
			z.object({
				workItem: WorkItemSchema,
				attempt: WorkAttemptSchema,
				resumed: z.boolean(),
				repository: WorkAttemptRepositorySchema.nullable().optional(),
			}),
		),

	heartbeatAttempt: oc
		.route({
			mcp: {
				tool: "heartbeat_work_attempt",
				kind: "write",
				renameFrom: "heartbeat_work_item_attempt",
				nameScopes: { heartbeat_work_attempt: "mcp:work" },
			},
			method: "POST",
			path: "/{id}/attempts/{attemptId}/heartbeat",
			summary: "Heartbeat Work Item attempt",
		})
		.input(
			z.object({
				id: z.uuid(),
				attemptId: z.uuid(),
				runnerSample: WorkAttemptRunnerSampleSchema.optional(),
				costMicros: z
					.number()
					.int()
					.nonnegative()
					.optional()
					.describe(
						"Spend committed so far by this Attempt, in micros; replaces the running total on its budget reservation.",
					),
			}),
		)
		.output(WorkAttemptSchema),

	pauseAttempt: oc
		.route({
			mcp: {
				tool: "pause_work_attempt",
				kind: "write",
				nameScopes: { pause_work_attempt: "mcp:work" },
			},
			method: "POST",
			path: "/{id}/attempts/pause",
			summary: "Pause a running Attempt",
			description:
				"Pause the running Attempt on a Work Item. It keeps its identity, executor and session, so its runner can keep the checkout and agent session; the Work stays held for it until it resumes or its pause hold ends. Heartbeats are refused while it is paused. A pause is not a failed run and does not count against the failure limit. The Attempt's own agent (any of its runner sessions) or the Work Item's owner or steward may pause it.",
		})
		.input(PauseWorkAttemptInputSchema)
		.output(WorkAttemptPauseResultSchema),

	resumeAttempt: oc
		.route({
			mcp: {
				tool: "resume_work_attempt",
				kind: "write",
				nameScopes: { resume_work_attempt: "mcp:work" },
			},
			method: "POST",
			path: "/{id}/attempts/resume",
			summary: "Resume a paused Attempt",
			description:
				"Resume a paused Attempt under its own executor and session fence and renew its lease. Refused when the Work changed version since the pause: settle the Attempt and start a new one instead.",
		})
		.input(ResumeWorkAttemptInputSchema)
		.output(WorkAttemptPauseResultSchema),

	issueAttemptProviderCredential: oc
		.route({
			mcp: { tool: "issue_work_attempt_provider_credential", kind: "write" },
			method: "POST",
			path: "/{id}/attempts/{attemptId}/provider-credential",
			summary: "Issue an Attempt's own-key or gateway provider credential",
			description:
				"Called by the runner holding the Attempt when its route runs on one of the organization's own keys or gateways. Returns a credential for this Attempt that expires on its own: an Attempt-scoped relay key for Anthropic, OpenAI, the Gemini API, Azure OpenAI, a gateway or a Bedrock key's Anthropic models (with transport relay), or temporary AWS credentials for a Bedrock key without a monthly spend limit. The relay checks the spend limit on every call. The key itself is never returned. Refused for an Attempt routed elsewhere, a key or gateway that is off, one over its monthly spend limit, or direct AWS credentials for a key with a spend limit.",
		})
		.input(issueAttemptProviderCredentialInputSchema)
		.output(issueAttemptProviderCredentialResultSchema),

	appendAttemptSteps: oc
		.route({
			mcp: { tool: "append_work_attempt_steps", kind: "write" },
			method: "POST",
			path: "/{id}/attempts/{attemptId}/steps",
			summary: "Report run steps",
			description:
				"Called by the runner holding the Attempt. Stores the new steps of its run and returns the follow-ups or stop waiting for it. A stale Attempt, or one held by another runner, is refused.",
		})
		.input(AppendWorkAttemptStepsInputSchema)
		.output(AppendWorkAttemptStepsResultSchema),

	listAttemptSteps: oc
		.route({
			mcp: {
				tool: "list_work_attempt_steps",
				kind: "read",
				nameScopes: { list_work_attempt_steps: "mcp:work" },
			},
			method: "GET",
			path: "/{id}/attempt-steps",
			summary: "List run steps",
			description:
				"Read the steps of a run on a Work Item, oldest first, with the messages sent to it. Without attemptId it reads the newest run.",
		})
		.input(ListWorkAttemptStepsInputSchema)
		.output(ListWorkAttemptStepsResultSchema),

	copySettledAttemptSteps: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/copy-settled-steps",
			summary: "Copy and verify one page of a settled Attempt's steps",
			// The storage migration pilot is run by a platform operator over direct RPC.
			mcp: { hidden: true },
		})
		.input(CopySettledWorkAttemptStepsInputSchema)
		.output(CopySettledWorkAttemptStepsResultSchema),

	sendAttemptMessage: oc
		.route({
			mcp: {
				tool: "send_work_attempt_message",
				kind: "write",
				nameScopes: { send_work_attempt_message: "mcp:work" },
			},
			method: "POST",
			path: "/{id}/attempt-messages",
			summary: "Send a follow-up to a run",
			description:
				"Send a follow-up to the run in progress on a Work Item. The agent applies it after its current turn ends; with interrupt set, the runner stops the current turn and applies it right away. An ended run can take an answer to its open question. Only the Work Item's owner or steward may send a message.",
		})
		.input(SendWorkAttemptMessageInputSchema)
		.output(WorkAttemptMessageSchema),

	stopAttempt: oc
		.route({
			mcp: {
				tool: "stop_work_attempt",
				kind: "write",
				nameScopes: { stop_work_attempt: "mcp:work" },
			},
			method: "POST",
			path: "/{id}/attempt-stop",
			summary: "Stop a run",
			description:
				"Ask the run in progress on a Work Item to stop. The runner ends the agent and settles the Attempt as cancelled. Needs a run in progress; only the Work Item's owner or steward may stop it.",
		})
		.input(StopWorkAttemptInputSchema)
		.output(WorkAttemptMessageSchema),

	listAgentRuns: oc
		.route({
			method: "GET",
			path: "/agent-runs",
			summary: "List agent runs started by tedis",
			description:
				"List the agent runs tedis started from a chat, newest first: whether each waits for a runner, runs or has ended, its newest step, the follow-ups not yet applied and, when it is not running, the reason the platform knows. A tedi reads only the runs it started.",
		})
		.route({
			mcp: {
				tool: "list_agent_runs",
				kind: "read",
				workNamespaceReadOnly: true,
				scope: "mcp:work.read",
			},
		})
		.input(ListAgentRunsInputSchema)
		.output(ListAgentRunsResultSchema),

	tellPersonAboutAgentRun: oc
		.route({
			method: "POST",
			path: "/{id}/agent-run-update",
			summary: "Tell the person about an agent run",
			description:
				"For the tedi that started an agent run from a chat: send the person an update about that run in the chat it was started from. Only that tedi may call it, and at most once per run in five minutes.",
		})
		.route({
			mcp: {
				tool: "tell_person_about_agent_run",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(TellPersonAboutAgentRunInputSchema)
		.output(TellPersonAboutAgentRunResultSchema),

	settleAttempt: oc
		.route({
			mcp: {
				tool: "settle_work_attempt",
				kind: "write",
				renameFrom: "settle_work_item_attempt",
				nameScopes: { settle_work_attempt: "mcp:work" },
			},
			method: "POST",
			path: "/{id}/attempts/{attemptId}/settle",
			summary: "Settle Work Item attempt",
		})
		.input(
			z.strictObject({
				id: z.uuid(),
				attemptId: z.uuid(),
				outcome: z.enum([
					"waiting_on_user",
					"landed_unverified",
					"succeeded",
					"failed",
					"rejected",
					"cancelled",
					"expired",
				]),
				summary: z.string().max(10_000).optional(),
				reviewPolicy: WorkItemReviewPolicySchema.optional().describe(
					"Raise the review policy at hand-in.",
				),
				complete: WorkAttemptCompletionSchema.optional().describe(
					"Hand in this exact Work revision. The review policy determines whether it completes immediately.",
				),
				settlement: WorkAttemptSettlementSchema.optional().describe(
					"Result delivered by the Attempt.",
				),
				metadata: JsonRecordSchema.optional(),
				repositoryLifecycle:
					WorkAttemptRepositoryLifecycleSchema.optional().describe(
						"Secret-free review, canonical GitHub main merge, and live deployment receipt for an Artifacts-backed Attempt.",
					),
				costMicros: z
					.number()
					.int()
					.nonnegative()
					.optional()
					.describe(
						"Spend committed by this Attempt, in micros. The budget reservation consumes exactly this amount; Omitted, the running total reported by heartbeats is used; with none, a succeeded/failed Attempt consumes its full reservation and a cancelled/expired one releases it.",
					),
			}),
		)
		.output(WorkAttemptCloseoutResultSchema),

	listAttempts: oc
		.route({
			mcp: {
				tool: "list_work_item_attempts",
				kind: "read",
				nameScopes: { list_work_item_attempts: "mcp:work" },
			},
			method: "GET",
			path: "/{id}/attempts",
			summary: "List Work Item attempts",
		})
		.input(ListWorkItemAttemptsInputSchema)
		.output(ListWorkItemAttemptsResultSchema),

	reviewAttemptRepository: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/repository/review",
			summary: "Review the immutable repository result of a settled Attempt",
		})
		.route({ mcp: { scope: "mcp:work.read" } })
		.input(WorkRepositoryReviewInputSchema)
		.output(WorkRepositoryReviewResultSchema),

	inspectAttemptRepository: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/repository/inspect",
			summary: "Inspect the active governed repository checkout",
		})
		.route({ mcp: { scope: "mcp:work.read" } })
		.input(
			RepositoryInspectionRequestSchema.and(
				z.object({ id: z.uuid(), attemptId: z.uuid() }),
			),
		)
		.output(RepositoryInspectionResultSchema),

	probeAttemptChanges: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/changes/probe",
			summary: "Probe live Changes delivery on a lane Attempt",
			description:
				"For an independently admitted external-agent Check holding its own live Attempt. Runs one status claim against the target lane Attempt and returns only counts and timings: no file paths, hashes, diffs or file content. Raw inspection stays owner/admin only.",
		})
		.route({ mcp: { scope: "mcp:work.read" } })
		.input(
			z.object({
				id: z.uuid(),
				attemptId: z.uuid(),
				checkWorkItemId: z.uuid(),
				checkAttemptId: z.uuid(),
			}),
		)
		.output(
			z.object({
				delivered: z.literal(true),
				attemptId: z.uuid(),
				harness: z.string().nullable(),
				entryCount: z.number().int().nonnegative(),
				truncated: z.boolean(),
				timedOut: z.boolean(),
				exitCode: z.number().int(),
				requestedAt: z.string(),
				reportedAt: z.string(),
				turnaroundMs: z.number().int().nonnegative().nullable(),
				reusedPriorAnswer: z.boolean(),
			}),
		),

	reportAttemptRepositoryInspection: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/repository/inspect/report",
			summary: "Report a bounded live repository inspection",
			description:
				"Called by the runner holding the Attempt to answer one inspection claim it received with its step report. An expired or already-answered claim is refused.",
		})
		.route({
			mcp: {
				tool: "report_attempt_repository_inspection",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(ReportWorkAttemptRepositoryInspectionInputSchema)
		.output(z.object({ accepted: z.boolean() })),

	openAttemptWorkstationPreview: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/workstation/preview/open",
			summary: "Open a declared Attempt-bound workstation preview",
			description:
				"Fetches one bounded capture of a preview declared on the active workstation lease for this Attempt. With `annotation`, the capture is attached as explicit Work evidence. Expired, revoked, undeclared, or foreign-workstation previews are refused.",
		})
		.route({ mcp: { scope: "mcp:work.read" } })
		.input(
			z.object({
				id: z.uuid(),
				attemptId: z.uuid(),
				previewId: z
					.string()
					.min(1)
					.max(200)
					.optional()
					.describe(
						"Selects the declared preview; required when more than one is declared. `port` selects by port instead.",
					),
				port: z.number().int().min(1024).max(65_535).optional(),
				path: z
					.string()
					.min(1)
					.max(2_000)
					.optional()
					.describe(
						"Request path fetched on the declared port; defaults to the declared path.",
					),
				annotation: z
					.string()
					.min(1)
					.max(2_000)
					.optional()
					.describe(
						"When present, the opened capture is attached to the Work Item as annotation evidence with this label.",
					),
			}),
		)
		.output(OpenAttemptWorkstationPreviewResultSchema),

	revokeAttemptWorkstationPreview: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/workstation/preview/revoke",
			summary: "Revoke a declared Attempt-bound workstation preview",
			description:
				"Marks the declared preview revoked on the workstation lease; later opens refuse.",
		})
		.route({ mcp: { scope: "mcp:work.write" } })
		.input(
			z.object({
				id: z.uuid(),
				attemptId: z.uuid(),
				previewId: z.string().min(1).max(200),
			}),
		)
		.output(RevokeAttemptWorkstationPreviewResultSchema),

	initializeRepositoryCandidate: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/repository/candidate/initialize",
			summary:
				"Freeze selected repository text files for shared candidate editing",
		})
		.route({
			mcp: {
				tool: "initialize_repository_candidate",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(InitializeRepositoryCandidateInputSchema)
		.output(RepositoryCandidateResultSchema),
	readRepositoryCandidate: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/repository/candidate/read",
			summary: "Read the shared repository candidate without writing Git",
		})
		.route({
			mcp: {
				tool: "read_repository_candidate",
				kind: "read",
				scope: "mcp:work.read",
			},
		})
		.input(RepositoryCandidateInputSchema)
		.output(RepositoryCandidateResultSchema),
	submitRepositoryCandidate: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/repository/candidate/submit",
			summary: "Submit an OT edit to a shared repository candidate",
		})
		.route({
			mcp: {
				tool: "submit_repository_candidate",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(SubmitRepositoryCandidateInputSchema)
		.output(RepositoryCandidateResultSchema),
	sealRepositoryCandidate: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/repository/candidate/seal",
			summary:
				"Seal an exact candidate stream position and digest without writing Git",
		})
		.route({
			mcp: {
				tool: "seal_repository_candidate",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(SealRepositoryCandidateInputSchema)
		.output(RepositoryCandidateResultSchema),

	applyRepositoryCandidate: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/repository/candidate/apply",
			summary:
				"Apply an exact sealed candidate to its isolated repository using the current executor",
		})
		.route({
			mcp: {
				tool: "apply_repository_candidate",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(ApplyRepositoryCandidateInputSchema)
		.output(RepositoryCandidatePublicationResultSchema),
	reconcileRepositoryCandidate: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/repository/candidate/reconcile",
			summary:
				"Observe prepared candidate publication without minting credentials or retrying writes",
		})
		.route({
			mcp: {
				tool: "reconcile_repository_candidate",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(RepositoryCandidateInputSchema)
		.output(RepositoryCandidatePublicationResultSchema),

	readAttemptRepository: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/repository/read",
			summary: "Read the immutable Artifacts repository bound to an Attempt",
		})
		.route({ mcp: { scope: "mcp:work.read" } })
		.input(
			WorkAttemptRepositoryReadRequestSchema.and(
				z.object({ id: z.uuid(), attemptId: z.uuid() }),
			),
		)
		.output(WorkAttemptRepositoryReadResultSchema),

	submitEvidence: oc
		.route({
			mcp: {
				tool: "submit_work_evidence",
				kind: "write",
				renameFrom: "submit_work_item_evidence",
				nameScopes: { submit_work_evidence: "mcp:work" },
			},
			method: "POST",
			path: "/{id}/evidence",
			summary: "Submit Work Item evidence",
			successStatus: 201,
		})
		.input(
			z.object({
				id: z.uuid().describe("Work Item the evidence is submitted on."),
				attemptId: z
					.uuid()
					.optional()
					.describe(
						"Your active Attempt on this Work Item. Omit only when the accountable owner or the system adds evidence without an Attempt; other callers are refused.",
					),
				claimKey: z
					.string()
					.min(1)
					.max(120)
					.describe(
						"Key of the acceptance claim this evidence supports, for example verification.",
					),
				kind: WorkEvidenceKindSchema.describe(
					"Evidence type in lowercase snake_case, for example commit, test_report or screenshot.",
				),
				uri: WorkEvidenceUriSchema.describe(
					"Locator of the evidence, such as artifact://<artifact-id>, a tedix:// workspace file or an https URL.",
				),
				digest: z
					.string()
					.max(300)
					.optional()
					.describe(
						"Content digest of the evidence, to let readers confirm it is unchanged.",
					),
				mediaType: z
					.string()
					.max(200)
					.optional()
					.describe("MIME type of the evidence, for example image/png."),
				label: z
					.string()
					.max(500)
					.optional()
					.describe("Short human-readable title shown with the evidence."),
				metadata: JsonRecordSchema.optional().describe(
					"Extra JSON details about the evidence, such as a run or commit reference.",
				),
			}),
		)
		.output(ResolvedWorkEvidenceSchema),

	listEvidence: oc
		.route({
			mcp: {
				tool: "list_work_evidence",
				kind: "read",
				renameFrom: "list_work_item_evidence",
				nameScopes: { list_work_evidence: "mcp:work" },
			},
			method: "GET",
			path: "/{id}/evidence",
			summary: "List Work Item evidence",
		})
		.input(
			z.strictObject({
				id: WorkItemIdOrPrefixSchema,
				cursor: WorkFactoryProjectionCursorSchema.optional().describe(
					"Opaque evidence-ledger cursor; omit to read the newest bounded page.",
				),
				limit: z.number().int().min(1).max(100).default(50),
			}),
		)
		.output(
			z.object({
				data: z.array(ResolvedWorkEvidenceSchema),
				nextCursor: WorkFactoryProjectionCursorSchema.nullable().describe(
					"Null when the Work Item has no further evidence page.",
				),
			}),
		),

	previewEvidence: oc
		.route({
			method: "GET",
			path: "/{id}/evidence/{evidenceId}/preview",
			summary: "Preview governed Work Item evidence",
		})
		.route({ mcp: { scope: "mcp:work.read" } })
		.input(
			z.object({
				id: z.uuid(),
				evidenceId: z.uuid(),
				agentRunScreenshot: z.literal(true).optional(),
			}),
		)
		.output(WorkEvidencePreviewSchema),

	wait: oc
		.route({
			mcp: {
				tool: "wait_work_item",
				renameFrom: "wait_work_items",
				endpointScope: "mcp:work.read",
			},
			method: "POST",
			path: "/wait",
			summary: "Wait for Work changes or answers",
		})
		.input(WorkWaitInputSchema)
		.output(WorkWaitResultSchema),

	listEvents: oc
		.route({
			mcp: {
				tool: "list_work_item_events",
				kind: "read",
				nameScopes: { list_work_item_events: "mcp:work" },
			},
			method: "GET",
			path: "/{id}/events",
			summary: "List immutable Work Item events",
		})
		.input(
			z.strictObject({
				id: WorkItemIdOrPrefixSchema,
				afterSequence: z
					.number()
					.int()
					.nonnegative()
					.optional()
					.describe(
						"Return only events with a sequence greater than this. Omit to start from the first event; pass the previous page's nextSequence to read the next page.",
					),
				limit: z
					.number()
					.int()
					.min(1)
					.max(200)
					.default(100)
					.describe("Maximum number of events to return (1-200, default 100)."),
			}),
		)
		.output(
			z.object({
				events: z.array(WorkEventSchema),
				nextSequence: z
					.number()
					.int()
					.positive()
					.nullable()
					.describe(
						"Pass this as afterSequence to read the next page. Null means the page was not full, so there are no more events yet.",
					),
			}),
		),
};
