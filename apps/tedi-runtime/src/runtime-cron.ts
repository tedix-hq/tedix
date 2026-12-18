import type { ChatTurnParams } from "./chat-turn-input";
import type { HttpPlatformClient } from "./brain/platform-client";
import { type CronFirePayload, type CronTemplateLike } from "./cron";
import { type EditableCronJob } from "./editable-cron-jobs";
import { type CronBudgetSuppression } from "./cron-budget-control";
import { type FacetWorkflowTurnInput } from "./delegated-work-lease";
import { type WorkflowDispatchContext } from "./workflow-start-watchdog";
import type { AgentTediDO } from "./do";
import type { State } from "./runtime-state";

export type CronFireOutcome =
	| {
			status: "dispatched";
			fireKey: string;
			runId: string;
			workflowId: string;
	  }
	| {
			status: "suppressed";
			fireKey: string;
			reason: string;
			resumesAt: string;
	  }
	| {
			status: "skipped";
			reason:
				| "empty_message"
				| "expired"
				| "orphaned_runtime"
				| "conversation_unstable"
				| "previous_run_open"
				| "schedule_changed";
	  }
	| {
			status: "held";
			reason: string;
			eligibleAt?: number;
	  };

export type PolicyCronReconcileReceipt = {
	ok: boolean;
	forceUpdate: boolean;
	templateCount: number;
	existingCount: number;
	plannedCount: number;
	appliedCount: number;
	actions: Array<{ op: "add" | "update" | "remove"; name: string }>;
	errors: string[];
};

export interface RuntimeCronHost {
	cronReconcileDone: boolean;
	cronReconcileRetryAt: number;
	state: State;
	reconcilePolicyPackCrons: (options?: {
		forceUpdate?: boolean;
	}) => Promise<PolicyCronReconcileReceipt>;
	env: Cloudflare.Env;
	cronReconcileQueue: Promise<void>;
	reconcilePolicyPackCronsNow: (options?: {
		forceUpdate?: boolean;
	}) => Promise<PolicyCronReconcileReceipt>;
	loadPolicyPackCronTemplates: (
		tediId: string,
	) => Promise<
		| { ok: true; templates: CronTemplateLike[] }
		| { ok: false; templates: CronTemplateLike[]; error: string }
	>;
	listSchedules: AgentTediDO["listSchedules"];
	cancelSchedule: AgentTediDO["cancelSchedule"];
	schedule: AgentTediDO["schedule"];
	cronProtectionError: (
		name: string | null | undefined,
		action: "remove" | "replace",
	) => Promise<string | null>;
	scheduleEvery: AgentTediDO["scheduleEvery"];
	getScheduleById: AgentTediDO["getScheduleById"];
	onCronFire: (
		payload: CronFirePayload,
		row?: CronFireRow,
	) => Promise<CronFireOutcome>;
	name: string;
	ctx: DurableObjectState<{}>;
	durableObjectReference: () => string;
	isOrphanedIsolateForCron: () => Promise<boolean>;
	confirmLegacyOrphanScheduleRemoval: (
		scheduleIds: string[],
	) => Promise<string[]>;
	cleanupOrphanSchedules: (input?: { expectedSlugs?: string[] }) => Promise<{
		doName: string;
		tediId: string;
		slug: string;
		orphaned: boolean;
		skippedReason?: "identity_missing" | "slug_mismatch";
		cancelledScheduleIds: string[];
		failedScheduleIds: string[];
		remainingScheduleIds: string[];
	}>;
	ensureIdentity: (hints?: {
		slug?: string;
		tediId?: string;
		orgId?: string;
		authSubject?: string;
	}) => Promise<void>;
	acceptRuntimeTurn: (
		runId: string,
		sessionKey: string,
		input: unknown,
		reuseAccepted?: boolean,
	) => Promise<void>;
	cronBudgetSuppression: () => Promise<CronBudgetSuppression | null>;
	stampCronExecution: (stamp: {
		phase: "started" | "finished";
		fireKey: string;
		cronName: string;
		runId?: string;
		startedAt: string;
		finishedAt?: string;
		status?: "success" | "failure";
		transitions?: Record<string, unknown>;
		error?: string;
	}) => Promise<void>;
	subAgent: AgentTediDO["subAgent"];
	recordWorkflowDispatch: (
		workflowInstanceId: string,
		ctx: {
			runId: string;
			traceId?: string;
			sessionKey: string;
			userText: string;
			userTs: number;
			workItemId?: string;
			cron?: WorkflowDispatchContext["cron"];
		},
	) => Promise<boolean>;
	dispatchAdmittedChatWorkflow: (
		binding: "CHAT_TURN_WORKFLOW",
		params: ChatTurnParams & Pick<FacetWorkflowTurnInput, "operatorConsent">,
		options: { id: string; agentBinding: "TEDI_AGENT" },
	) => Promise<void>;
	clearWorkflowDispatch: (
		workflowInstanceId: string,
		imageCleanup?: "terminal" | "cancelled",
	) => Promise<void>;
	getPlatformClient: () => Promise<HttpPlatformClient | null>;
	identityValue: (value: string | null | undefined) => string | undefined;
}

export type CronFireRow = {
	id?: string;
	time?: number;
	editable?: EditableCronJob;
};
