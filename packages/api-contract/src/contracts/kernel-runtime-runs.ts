import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	CancelHomeRunInputSchema,
	ControlRunSteeringInputSchema,
	RespondHomeApprovalInputSchema,
	RetryHomeRunInputSchema,
	RunSteeringMessageSchema,
	SteerHomeRunInputSchema,
} from "../schemas/kernel-run-control";
import {
	HomeRunTraceSchema,
	ReadHomeRunEventsInputSchema,
	ReadHomeRunInputSchema,
} from "../schemas/kernel-run-trace";
import {
	HomeRunDetailSchema,
	HomeRunSchema,
	HomeRunSetSchema,
	ReadHomeRunSetInputSchema,
} from "../schemas/kernel-runs";
import {
	HomePlanAssignmentApprovalResultSchema,
	HomePlanSchema,
} from "../schemas/kernel-runtime";
import {
	ReadOperatorRecordsInputSchema,
	ReadOperatorRecordsOutputSchema,
} from "../schemas/operator-records";
import { RuntimeStreamReadOutputSchema } from "../schemas/runtime-submissions";

export const kernelRuntimeRunsContract = {
	readOperatorRecords: oc
		.route({
			description: "Read the operator records associated with a kernel run.",
			method: "POST",
			path: "/operator-records/read",
			mcp: { scope: "mcp:tedis.read" },
		})
		.input(ReadOperatorRecordsInputSchema)
		.output(ReadOperatorRecordsOutputSchema),

	readRunSet: oc
		.route({
			method: "GET",
			path: "/conversations/{conversationId}/run-set",
			summary: "Read Tedix Home run set",
			description:
				"Returns durable per-conversation Home run membership and active run ids for cockpit work-card rendering.",
			mcp: { scope: "mcp:tedis.read" },
		})
		.input(ReadHomeRunSetInputSchema)
		.output(z.object({ runSet: HomeRunSetSchema })),

	readRun: oc
		.route({
			mcp: {
				homeAliases: ["read_home_run", "read_home_run_compact"],
				homeScope: "mcp:messaging.read",
				endpointScope: "mcp:tedis.read",
			},
			method: "GET",
			path: "/runs/{runId}",
			summary: "Read one Tedix Home run",
			description:
				"Returns a single org-scoped Home run with reconciled delegated child-run status for cockpit work-card inspection.",
		})
		.input(ReadHomeRunInputSchema)
		.output(z.object({ run: HomeRunDetailSchema })),

	readRunTrace: oc
		.route({
			mcp: {
				homeAliases: ["read_home_trace"],
				homeScope: "mcp:messaging.read",
				endpointScope: "mcp:tedis.read",
			},
			method: "GET",
			path: "/runs/{runId}/trace",
			summary: "Read one converged multi-tedi Home run trace",
			description:
				"Assembles one bounded reference graph across the parent Kernel events, delegated tedi events, artifacts, workstation events, wake receipts, and final synthesis. Canonical ledgers remain the source of truth.",
		})
		.input(ReadHomeRunInputSchema)
		.output(z.object({ trace: HomeRunTraceSchema })),

	readRunEvents: oc
		.route({
			mcp: {
				homeAliases: ["read_home_run_events"],
				homeScope: "mcp:messaging.read",
				endpointScope: "mcp:tedis.read",
			},
			method: "GET",
			path: "/runs/{runId}/events",
			summary: "Read a Tedix Home run's durable event stream by offset",
			description:
				"Canonical-D1 replay of a Home run's runtime events from a run-local offset (or tail=N for the latest slice). Returns a stream receipt with nextOffset plus terminal/closed state for resume-by-offset clients.",
		})
		.input(ReadHomeRunEventsInputSchema)
		.output(RuntimeStreamReadOutputSchema),

	cancelRun: oc
		.route({
			method: "POST",
			path: "/runs/{runId}/cancel",
			summary: "Cancel a Tedix Home run",
			description:
				"Marks an active org-scoped Home run as canceled and records a run.canceled event. No-ops with an error when the run is already terminal.",
			mcp: { scope: "mcp:tedis.write" },
		})
		.input(CancelHomeRunInputSchema)
		.output(z.object({ run: HomeRunSchema })),

	controlRunSteering: oc
		.route({
			description:
				"Control steering for a kernel run using its run ID and the requested action.",
			mcp: { hidden: true, retired: true, scope: "mcp:tedis.write" },
		})
		.input(ControlRunSteeringInputSchema)
		.output(z.object({ messages: z.array(RunSteeringMessageSchema) })),

	steerRun: oc
		.route({
			method: "POST",
			path: "/runs/{runId}/steer",
			summary: "Steer an active Tedix Home run",
			description:
				"Records an operator steering instruction on an active Home run without canceling the parent conversation. The instruction is persisted as a Home transcript/event row and appears on the run metadata for reconciliation and audit.",
			mcp: { scope: "mcp:tedis.write" },
		})
		.input(SteerHomeRunInputSchema)
		.output(z.object({ run: HomeRunSchema })),

	respondApproval: oc
		.route({
			method: "POST",
			path: "/runs/{runId}/approval/respond",
			summary: "Approve or reject what a Tedix Home run is waiting on",
			description:
				"The single Home approval surface. A resumeOnly request has no decision and continues an existing unchanged recorded delegation approval; it never creates a new approval decision. Resolves the run's pending target from the run itself: a parked write-action approval card (kind home_tool_write — approve executes the server-stored call exactly once via the canonical approval latch; reject cancels the run without executing), a Home delegation recommendation or workstation attachment work order (approve dispatches the certified work order; reject cancels it), or a proposed Home plan (approve promotes assignments into Work Items and dispatches; reject cancels assignments, plan, run, and linked Work Items).",
			mcp: { scope: "mcp:memory.admin" },
		})
		.input(RespondHomeApprovalInputSchema)
		.output(
			z.object({
				run: HomeRunSchema,
				homePlan: HomePlanSchema.optional(),
				assignments: z.array(HomePlanAssignmentApprovalResultSchema),
			}),
		),

	startGoalLoop: oc
		.route({
			method: "POST",
			path: "/goal-loop/start",
			summary: "Start a durable kernel goal loop",
			description:
				"Starts the KERNEL_GOAL_LOOP_WORKFLOW durable Workflow wrapping the kernel's governed self-prompting loop (loop-engineering.md L2). Submits `content` as repeated Home turns until the checker (deterministic regex, adversarial LLM judge, or work_items — every leaf completion unit under `objectiveId` evidence-certified `done`) is satisfied or a ceiling (maxTurns/budgetUsd/stall) trips. Completion is a point-in-time certified snapshot; new work may reopen the objective. Poll via workflows.getStatus with the returned workflowId (type 'goal_loop').",
			mcp: { scope: "mcp:tedis.write" },
		})
		.input(
			z.object({
				organizationId: z.string().optional(),
				content: z.string().min(1),
				condition: z.string().min(1),
				maxTurns: z.number().int().min(1).max(8).optional(),
				budgetUsd: z.number().positive().optional(),
				evaluator: z
					.enum(["deterministic", "adversarial", "work_items"])
					.optional(),
				objectiveId: z.string().optional(),
				conversationId: z.string().optional(),
			}),
		)
		.output(
			z.object({
				workflowId: z.string(),
			}),
		),

	retryRun: oc
		.route({
			method: "POST",
			path: "/runs/{runId}/retry",
			summary: "Retry a failed Tedix Home routing or delegated run",
			description:
				"Retries a terminal failed run. Model failures before routing replay the saved message through current ingress authorization and policy, sharing one retry run for repeated or concurrent calls. Delegated failures re-dispatch the stored delegation work order to the same target under a fresh run id. The original run remains failed. Routing failures expose run.metadata.routeFailure with code HOME_ROUTE_UNAVAILABLE, retryable=true and retryRunId.",
			mcp: {
				hidden: true,
				retired: true,
				endpointScope: true,
				scope: "mcp:tedis.write",
			},
		})
		.input(RetryHomeRunInputSchema)
		.output(
			z.object({
				run: HomeRunSchema,
				newRunId: z.string(),
			}),
		),
};
