import { DesktopRoutesSchema } from "./machines";
import * as z from "zod";
import {
	CreditUseWithHeadroomSchema,
	PlanAllowanceForecastSchema,
} from "./allowance-forecast";
import { RunnerPlanUsageSchema } from "./runner-plan-usage";
import { WorkItemPrioritySchema } from "./work-item-record";
import { MachineNameSchema, ReportedMachineToolsSchema } from "./machines";
import {
	WorkAttemptOutcomeSchema,
	WorkAttemptStatusSchema,
} from "./work-attempts";

const savedGatewayProviderIdSchema = z
	.string()
	.regex(/^gateway\/[a-z0-9][a-z0-9-]{0,39}$/);

export const GatewayVerificationGrantSchema = z.strictObject({
	principalId: z.uuid(),
	/** Map each saved test provider ID to the one saved model it may probe. */
	fixtures: z.record(
		savedGatewayProviderIdSchema,
		z.string().trim().min(1).max(200),
	),
});

export const verifySavedGatewayInputSchema = z.strictObject({
	providerId: savedGatewayProviderIdSchema,
});

export const SAVED_GATEWAY_VERIFICATION_TOOL = {
	name: "verify_saved_gateway",
	endpoint: "dispatcherHealth/verifySavedGateway",
} as const;

export const RUNNER_SUPERVISOR_ENTRY = "tedix:app/runner-supervisor";
export const RunnerSupervisorConfigSchema = z
	.object({
		dailyGoal: z.number().int().min(1).max(100).default(7),
	})
	.default({ dailyGoal: 7 });

export const SupervisorRoutingEventSchema = z.object({
	id: z.string(),
	at: z.iso.datetime(),
	workItemId: z.uuid(),
	title: z.string(),
	decisionModel: z.string(),
	executor: z.string().nullable(),
	likelihood: z.number().min(0).max(1).nullable(),
});

export const SupervisorActivityResultSchema = z.object({
	total: z.number().int().nonnegative(),
	recent: z.array(
		z.object({
			id: z.uuid(),
			title: z.string(),
			liveAt: z.iso.datetime(),
		}),
	),
	routing: z.array(SupervisorRoutingEventSchema),
});

export const DispatcherHealthSettingsSchema = z.strictObject({
	staleAfterMinutes: z.number().int().min(1).max(10080).optional(),
	reportStaleAfterSeconds: z.number().int().min(1).max(604800).optional(),
	alarmIntervalMinutes: z
		.number()
		.int()
		.min(2)
		.max(1440)
		.multipleOf(2)
		.optional(),
	enabled: z.boolean().optional(),
});
export type DispatcherHealthSettings = z.infer<
	typeof DispatcherHealthSettingsSchema
>;

/** Cadence of the supervisor's full machine health report. */
export const DISPATCHER_HEALTH_REPORT_INTERVAL_MS = 2 * 60 * 1000;

export const DEFAULT_DISPATCHER_HEALTH_SETTINGS = {
	staleAfterMinutes: 45,
	reportStaleAfterSeconds: 300,
	alarmIntervalMinutes: 2,
	enabled: true,
} as const;

export function resolveDispatcherHealthSettings(value: unknown) {
	const parsed = DispatcherHealthSettingsSchema.safeParse(value);
	const settings = parsed.success ? parsed.data : {};
	return {
		staleAfterMinutes:
			settings.staleAfterMinutes ??
			DEFAULT_DISPATCHER_HEALTH_SETTINGS.staleAfterMinutes,
		reportStaleAfterSeconds:
			settings.reportStaleAfterSeconds ??
			DEFAULT_DISPATCHER_HEALTH_SETTINGS.reportStaleAfterSeconds,
		alarmIntervalMinutes:
			settings.alarmIntervalMinutes ??
			DEFAULT_DISPATCHER_HEALTH_SETTINGS.alarmIntervalMinutes,
		enabled: settings.enabled ?? DEFAULT_DISPATCHER_HEALTH_SETTINGS.enabled,
	};
}

const BoundedIdSchema = z.string().trim().min(1).max(128);

const SupervisorWorkSchema = z.object({
	id: z.uuid(),
	priority: WorkItemPrioritySchema.optional(),
	title: z.string().min(1).max(200).optional(),
});

export const NativeProviderActivitySchema = z.object({
	state: z.enum([
		"provider_progress",
		"provider_waiting",
		"tool_pending",
		"tool_running",
		"approval_wait",
		"provider_stall_warning",
		"provider_stall_stopped",
		"provider_stalled",
	]),
	observedAt: z.iso.datetime(),
	tool: z.string().trim().min(1).max(100).optional(),
});
export type NativeProviderActivity = z.infer<
	typeof NativeProviderActivitySchema
>;

export const MAX_REPORTED_HOSTED_SESSIONS = 100;
export const ReportedHostedSessionSchema = SupervisorWorkSchema.extend({
	provider: z.string().trim().min(1).max(80),
	attemptId: z.uuid().optional(),
});

export const SupervisorActivitySchema = z.object({
	current: z
		.array(
			SupervisorWorkSchema.extend({
				phase: z.enum(["starting", "working", "finishing"]),
				nativeActivity: NativeProviderActivitySchema.optional(),
			}),
		)
		.max(3),
	currentCount: z.number().int().min(0).max(10_000),
	/** Running hosted turns, independent of the short current-task sample. */
	hostedSessions: z
		.array(ReportedHostedSessionSchema)
		.max(MAX_REPORTED_HOSTED_SESSIONS)
		.optional(),
	waiting: z
		.array(
			SupervisorWorkSchema.extend({
				reason: z.enum([
					"retry",
					"confirmation",
					"reply",
					"completion",
					"held",
				]),
				retryAt: z.iso.datetime().nullable(),
			}),
		)
		.max(3),
	nextCheckAt: z.iso.datetime().nullable(),
	lastCompleted: SupervisorWorkSchema.extend({
		completedAt: z.iso.datetime(),
	}).nullable(),
});
export type SupervisorActivity = z.infer<typeof SupervisorActivitySchema>;

export const DispatcherReliabilitySchema = z
	.object({
		coverageStartedAt: z.iso.datetime(),
		windowStartedAt: z.iso.datetime(),
		observedAt: z.iso.datetime(),
		runners: z
			.array(
				z.object({
					runner: z.string().trim().min(1).max(64),
					held: z.number().int().min(0).max(10_000),
					supervisorKills: z.number().int().min(0).max(10_000),
				}),
			)
			.max(100),
		/** The newest runs the runner stopped, with the Work they belonged to. */
		recentKills: z
			.array(
				z.object({
					at: z.iso.datetime(),
					runner: z.string().trim().min(1).max(64),
					attemptId: z.string().min(1).max(300),
					workItemId: z.uuid().optional(),
				}),
			)
			.max(20)
			.optional(),
	})
	.refine(
		(value) =>
			Date.parse(value.observedAt) - Date.parse(value.windowStartedAt) ===
				86_400_000 &&
			Date.parse(value.coverageStartedAt) <= Date.parse(value.observedAt),
		{
			message:
				"Reliability observations must describe a 24-hour window with valid coverage",
		},
	);
export type DispatcherReliability = z.infer<typeof DispatcherReliabilitySchema>;

export const DispatcherIdleSchema = z.object({
	observedAt: z.iso.datetime(),
	held: z.number().int().min(0).max(10000),
	waitingOnPerson: z.number().int().min(0).max(10000),
	noCoordinator: z.number().int().min(0).max(10000),
	other: z.number().int().min(0).max(10000),
	complete: z.boolean(),
});
export type DispatcherIdle = z.infer<typeof DispatcherIdleSchema>;

export const DispatcherSkipsSchema = z.object({
	observedAt: z.iso.datetime(),
	entries: z
		.array(
			z.object({
				workItemId: z.uuid(),
				reason: z.string().trim().min(1).max(500),
				since: z.iso.datetime(),
				retryAt: z.iso.datetime().nullable().optional(),
			}),
		)
		.max(20),
	total: z.number().int().min(0).max(10_000).optional(),
});
export type DispatcherSkips = z.infer<typeof DispatcherSkipsSchema>;

export const ReportedProviderModelSchema = z.object({
	id: z.string().trim().min(1).max(200),
	label: z.string().trim().min(1).max(200).optional(),
	efforts: z.array(z.string().trim().min(1).max(40)).max(12).optional(),
	/** Tokens of context a local model server has loaded for this model. */
	contextLength: z.number().int().positive().optional(),
});
export type ReportedProviderModel = z.infer<typeof ReportedProviderModelSchema>;

const ReportedSubscriptionUseSchema = z.object({
	interactivePercent: z.number().nonnegative(),
	runnerPercent: z.number().nonnegative(),
});

const ProviderPauseKindSchema = z.enum([
	"budget",
	"auth",
	"preparation",
	"fast-failures",
]);
export const ReportedProviderPauseSchema = z.object({
	provider: z.string().min(1).max(100),
	executor: z.string().min(1).max(64).optional(),
	kind: ProviderPauseKindSchema,
	startedAt: z.iso.datetime(),
	until: z.iso.datetime(),
});
export type ReportedProviderPause = z.infer<typeof ReportedProviderPauseSchema>;

export const ReportedProviderStatusSchema = z.object({
	executor: z.string().min(1).max(64).optional(),
	/** `local` for a model server on the machine; Tedix never holds its login. */
	kind: z.enum(["subscription", "local"]).optional(),
	id: z.string().trim().min(1).max(80),
	name: z.string().trim().min(1).max(100),
	connected: z.boolean(),
	status: z.string().trim().min(1).max(80).optional(),
	/** The agent CLI's version on this machine, e.g. Codex "0.130.0". */
	version: z.string().trim().min(1).max(64).optional(),
	/** The signed-in account the CLI reports (email or label), never a key. */
	account: z.string().trim().min(1).max(200).optional(),
	/** `unsupported`: older than the runner supports; `update-available`: newer exists. */
	versionIssue: z.enum(["unsupported", "update-available"]).optional(),
	recommendedVersion: z.string().trim().min(1).max(64).optional(),
	allowanceLeftPercent: z.number().min(0).max(100).nullable().optional(),
	resetsAt: z.iso.datetime().nullable().optional(),
	backoffUntil: z.iso.datetime().nullable().optional(),
	backoffKind: ProviderPauseKindSchema.nullable().optional(),
	backoffStartedAt: z.iso.datetime().optional(),
	recentFailures: z
		.object({
			attempts: z.number().int().nonnegative(),
			fastFailures: z.number().int().nonnegative(),
		})
		.optional(),
	/** Estimated share of subscription allowance used over the past seven days. */
	subscriptionUse: ReportedSubscriptionUseSchema.optional(),
	/** Weekly pace: whether use runs ahead of what the reserve allows by now. */
	pace: z
		.object({
			ahead: z.boolean(),
			usedPercent: z.number().min(0).max(100),
			allowedPercent: z.number().min(0).max(100),
			reservePercent: z.number().min(0).max(100),
			subscriptionUse: ReportedSubscriptionUseSchema.optional(),
			burnPercentPerHour: z.number().nonnegative().optional(),
			floorAt: z.iso.datetime().optional(),
			resetsAt: z.iso.datetime().optional(),
		})
		.nullable()
		.optional(),
	models: z.array(ReportedProviderModelSchema).max(100).optional(),
	planUsage: RunnerPlanUsageSchema.optional(),
});
export type ReportedProviderStatus = z.infer<
	typeof ReportedProviderStatusSchema
>;

/** An agent host app's own name, as its native integration supplies it. */
export const HostAppNameSchema = z.string().trim().min(1).max(100);
export const MachineAdmissionHealthSchema = z.object({
	availableMemoryBytes: z.number().int().nonnegative().optional(),
	minAvailableMemoryBytes: z.number().int().positive().optional(),
	availableDiskBytes: z.number().int().nonnegative().optional(),
	minAvailableDiskBytes: z.number().int().positive().optional(),
	holdReason: z.string().max(500).nullable(),
});

export const SUPERVISOR_MACHINE_EVENT_KINDS = [
	"watchdog_kill",
	"runner_exit",
	"supervisor_start",
	"supervisor_stop",
	"health_report_failed",
	"cli_update",
] as const;

/**
 * Machine-wide supervisor observations that otherwise live only in local log
 * files. Only organization-neutral events are reported, because one
 * supervisor serves several organizations.
 */
export const SupervisorMachineEventsSchema = z.object({
	observedAt: z.iso.datetime(),
	windowStartedAt: z.iso.datetime(),
	counts: z.record(
		z.enum(SUPERVISOR_MACHINE_EVENT_KINDS),
		z.number().int().min(0).max(100_000),
	),
	recent: z
		.array(
			z.object({
				at: z.iso.datetime(),
				kind: z.enum(SUPERVISOR_MACHINE_EVENT_KINDS),
				runner: z.string().trim().min(1).max(64).optional(),
				text: z.string().min(1).max(300),
			}),
		)
		.max(20),
	pushQueues: z
		.array(
			z.object({
				repo: z.string().trim().min(1).max(64),
				waiting: z.number().int().min(0).max(10_000),
				oldestWaitingSince: z.iso.datetime().nullable().optional(),
				holderSince: z.iso.datetime().nullable(),
				lastTrainFinishedAt: z.iso.datetime().nullable(),
				failedGatesLastHour: z.number().int().min(0).max(10_000),
			}),
		)
		.max(10),
});
export type SupervisorMachineEvents = z.infer<
	typeof SupervisorMachineEventsSchema
>;

export const DispatcherAdmissionReferenceSchema = z.object({
	attemptId: z.uuid(),
	workItemId: z.uuid(),
});
export type DispatcherAdmissionReference = z.infer<
	typeof DispatcherAdmissionReferenceSchema
>;

export const SupervisorDutyHealthSchema = z.object({
	id: z.string().trim().min(1).max(256),
	kind: z.enum(["service", "task"]),
	state: z.enum(["running", "waiting", "stopped", "failed", "unknown"]),
	observedAt: z.iso.datetime(),
	lastRunAt: z.iso.datetime().nullable(),
	lastExitAt: z.iso.datetime().nullable(),
	lastExitCode: z.number().int().nullable(),
	lastExecutor: z.string().min(1).max(64).nullable(),
	restartsLastHour: z.number().int().min(0).max(1000),
	recentRestarts: z.array(z.iso.datetime()).max(20).optional(),
	retryAt: z.iso.datetime().nullable(),
	lastProblem: z.string().min(1).max(500).nullable(),
	problemSince: z.iso.datetime().nullable().optional(),
	admission: MachineAdmissionHealthSchema.optional(),
	dispatcherHoldReason: z.string().max(500).nullable().optional(),
	/** The lane's admission pointer, resolved against the Work ledger on read. */
	latestAdmission: DispatcherAdmissionReferenceSchema.optional(),
	activity: SupervisorActivitySchema.optional(),
	reliability: DispatcherReliabilitySchema.optional(),
	idle: DispatcherIdleSchema.optional(),
	skips: DispatcherSkipsSchema.optional(),
	/** The policy the dispatcher applied. Zero means the platform default. */
	appliedRoutingRevision: z.int().nonnegative().optional(),
	desktopRoutes: DesktopRoutesSchema.optional(),
	providers: z.array(ReportedProviderStatusSchema).max(32).optional(),
	providerPauses: z.array(ReportedProviderPauseSchema).max(30).optional(),
	planUsage: z
		.record(z.string().min(1).max(64), RunnerPlanUsageSchema)
		.optional(),
	/** Each plan's forecast to reset: allowance left at reset and days short, with the reading's age. */
	allowanceForecast: z
		.record(z.string().min(1).max(64), PlanAllowanceForecastSchema)
		.optional(),
	/** Credit picks made while a subscription window had spendable allowance. */
	creditUseWithHeadroom: CreditUseWithHeadroomSchema.optional(),
	/** The host app's own name, reported by a lane that runs an agent host. */
	hostAppName: HostAppNameSchema.optional(),
	/** Sent on the supervisor's own heartbeat row. */
	machineEvents: SupervisorMachineEventsSchema.optional(),
});
export type SupervisorDutyHealth = z.infer<typeof SupervisorDutyHealthSchema>;

export const DispatcherHealthTopReasonSchema = z.object({
	reason: z.string().trim().min(1).max(500),
	count: z.number().int().min(1).max(1_000_000),
});

const CliVersionSchema = z.string().trim().min(1).max(64).nullable().optional();

export const ReportDispatcherHealthInputSchema = z.object({
	reporterId: BoundedIdSchema,
	executor: z.string().trim().min(1).max(64),
	lane: BoundedIdSchema,
	running: z.boolean(),
	observedAt: z.iso.datetime(),
	lastAdmissionAt: z.iso.datetime().nullable(),
	topReason: DispatcherHealthTopReasonSchema.nullable(),
	duty: SupervisorDutyHealthSchema.nullable().optional(),
	cliVersion: CliVersionSchema,
	/** The readable name of the machine this runner is on. */
	machineName: MachineNameSchema.nullable().optional(),
	/** The machine tools this machine accepts; empty switches them off. */
	machineTools: ReportedMachineToolsSchema.nullable().optional(),
	/** The skill this runner reads as its standing rules on every pass. */
	rulesSkillId: z.uuid().nullable().optional(),
});

export const DispatcherHealthReportSchema = z.object({
	reporterId: BoundedIdSchema,
	executor: z.string().trim().min(1).max(64),
	lane: BoundedIdSchema,
	running: z.boolean(),
	observedAt: z.iso.datetime(),
	reportedAt: z.iso.datetime(),
	lastAdmissionAt: z.iso.datetime().nullable(),
	topReason: DispatcherHealthTopReasonSchema.nullable(),
	duty: SupervisorDutyHealthSchema.omit({ latestAdmission: true })
		.nullable()
		.optional(),
	/** Canonical state of the latest admission identified by this lane's report. */
	latestAdmittedAttempt: DispatcherAdmissionReferenceSchema.extend({
		startedAt: z.iso.datetime(),
		finishedAt: z.iso.datetime().nullable(),
		runtimeState: WorkAttemptStatusSchema,
		outcome: WorkAttemptOutcomeSchema.nullable(),
	})
		.nullable()
		.optional(),
	machineName: MachineNameSchema.nullable().optional(),
	cliVersion: CliVersionSchema,
	machineWriteEnabled: z.boolean().nullable().optional(),
	ageSeconds: z.number().int().nonnegative(),
	staleAfterSeconds: z.number().int().positive(),
	stale: z.boolean(),
	/** Stale while its machine still reports: the supervisor no longer runs it. */
	retired: z.boolean().optional(),
});

export const ListDispatcherHealthResultSchema = z.object({
	reportedAt: z.iso.datetime(),
	currentRoutingRevision: z.int().nonnegative().optional(),
	data: z.array(DispatcherHealthReportSchema),
});

export type DispatcherHealthReport = z.infer<
	typeof DispatcherHealthReportSchema
>;

/** What a live change notice can name besides a Work change. */
export const LIVE_CHANGE_TOPICS = [
	"runners",
	"steps",
	"approvals",
	"activity",
	"sessions",
	"runs",
	"revisions",
	"access",
	"unread",
] as const;
export type LiveChangeTopic = (typeof LIVE_CHANGE_TOPICS)[number];

/**
 * One notice on the live change stream. It names what changed and carries no
 * data: the screen reads again through that read's own access check.
 * "connected" means the subscription is open, so reads made from now on
 * cannot miss a change. "changed" is a Work change. "unread" goes only to
 * people whose own unread counts or recent chats may have moved.
 */
export const LiveChangeNoticeSchema = z.enum([
	"connected",
	"changed",
	"heartbeat",
	...LIVE_CHANGE_TOPICS,
]);
export type LiveChangeNotice = z.infer<typeof LiveChangeNoticeSchema>;

/** A hidden window that only has to hear about approvals asks for just those. */
export const WatchLiveChangesInputSchema = z
	.object({ only: z.literal("approvals").optional() })
	.optional();

/**
 * Sent once before "connected": what changed in the last `coveredMs`, and how
 * long ago. A screen that read a moment before it connected reads again only
 * what changed since. A change may look newer than it is, never older.
 */
export const RecentLiveChangesSchema = z.object({
	coveredMs: z.number(),
	changes: z.array(
		z.object({ notice: LiveChangeNoticeSchema, ageMs: z.number() }),
	),
});
export type RecentLiveChanges = z.infer<typeof RecentLiveChangesSchema>;

export const LiveChangeEventSchema = z.union([
	LiveChangeNoticeSchema,
	RecentLiveChangesSchema,
]);
