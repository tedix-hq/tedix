import {
	JsonValueSchema,
	type JsonValue,
} from "@tedix/api-contract/schemas/common";
import {
	appTriggerDefinition,
	appTriggerEnabled,
	type AppTriggerChoice,
	type AppRuntimeTrigger,
} from "@tedix/api-contract/schemas/os-app-runtime";
import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";
import { coreDb } from "@tedix/db/core-store/scope";
import type { DbQueryClient } from "@tedix/db/query-client";
import {
	listTriggeredRuntimeApps,
	setOsAppScheduleNextRun,
} from "@tedix/db/queries/os-workspaces/app-triggers";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import { getLatestReportedSkillRun } from "@tedix/db/queries/skill-runs/reports";
import { agentReviewProjectId } from "./agent-review-config";
import { loadAppRuntimeManifest } from "./os-app-runtime-code";
import {
	appTriggerActor,
	appTriggerExecutionId,
	fireAppTrigger,
	triggersOf,
	type TriggeredApp,
} from "./os-app-triggers";
import { SKIPPED_RUN_RESULT_STATUSES } from "./workspace-schedules";

/** The platform tick that checks schedules and skill results runs every two minutes. */
const APP_TRIGGER_TICK_MS = 120_000;
const APP_LIMIT = 200;
/** Work projects one scan reads, shared by every work trigger bound to them. */
const WORK_PROJECT_LIMIT = 20;
/** Work items one trigger looks at per scan, and how many it may start. */
const WORK_ITEM_LIMIT = 100;
const WORK_RUN_LIMIT = 10;

type Db = DbQueryClient;

type AppTriggerScanResult = {
	apps: number;
	ran: number;
	duplicate: number;
	failed: number;
};

/** SQLite `datetime('now')` text is UTC without a zone; read it as UTC. */
function utcMillis(value: string): number {
	return Date.parse(/T/.test(value) ? value : `${value.replace(" ", "T")}Z`);
}

async function dispatchAppSchedule(
	env: Parameters<typeof fireAppTrigger>[0],
	db: Db,
	app: TriggeredApp,
	trigger: Extract<AppRuntimeTrigger, { kind: "schedule" }>,
	choices: Record<string, AppTriggerChoice>,
	scheduledTime: number,
) {
	if (!appTriggerEnabled(trigger, choices)) return "disabled";
	const cursor = {
		...app,
		triggerId: trigger.id,
		definition: appTriggerDefinition(trigger),
	};
	const savedAt = utcMillis(app.revisionCreatedAt);
	let firedAt = choices[trigger.id]?.nextRunAt;
	if (!firedAt || Date.parse(firedAt) < savedAt) {
		// A switch has no cursor until its first scan. Start in the ordinary
		// scan window rather than replaying time before it was turned on.
		const after = firedAt
			? savedAt - 1
			: Math.max(savedAt - 1, scheduledTime - APP_TRIGGER_TICK_MS);
		const nextRunAt = nextSkillScheduleFireAt(trigger.cron, after);
		if (
			!(await setOsAppScheduleNextRun(db, {
				...cursor,
				expectedNextRunAt: firedAt,
				nextRunAt,
			}))
		)
			return "disabled";
		firedAt = nextRunAt;
	}
	if (Date.parse(firedAt) > scheduledTime) return "disabled";
	const executionId = await appTriggerExecutionId([
		app.gadgetId,
		trigger.id,
		"schedule",
		firedAt,
	]);
	const outcome = await fireAppTrigger(
		env,
		db,
		app,
		trigger,
		{ trigger: trigger.id, kind: "schedule", firedAt },
		executionId,
	);
	// A stored receipt (including a failed run) consumes the occurrence.
	// Coalesce any further missed occurrences into this one catch-up run.
	if (outcome !== "disabled")
		await setOsAppScheduleNextRun(db, {
			...cursor,
			expectedNextRunAt: firedAt,
			nextRunAt: nextSkillScheduleFireAt(trigger.cron, scheduledTime),
		});
	return outcome;
}

type WorkProgress = Awaited<
	ReturnType<typeof import("./os-app-work-progress").computeWorkProgress>
>;

/**
 * Run a work trigger once for each item and state in `when` that the bound
 * project shows now. It reads Work only for an app whose saved revision grants
 * `work.read` on the slot and whose author is still a member with build access;
 * otherwise nothing is read and nothing runs.
 */
async function dispatchAppWork(
	env: Parameters<typeof fireAppTrigger>[0] &
		Pick<CloudflareEnv, "DESCOPE_PROJECT_ID" | "AGENT_REVIEW_PROJECT_ID">,
	db: Db,
	app: TriggeredApp,
	trigger: Extract<AppRuntimeTrigger, { kind: "work" }>,
	gadget: { triggerEnabled: Record<string, AppTriggerChoice> },
	resources: Awaited<ReturnType<typeof listOsWorkspaceResources>>,
	reads: Map<string, Promise<WorkProgress | null>>,
	result: AppTriggerScanResult,
) {
	if (!appTriggerEnabled(trigger, gadget.triggerEnabled)) return;
	const resource = resources.find(
		(row) =>
			row.slot === trigger.slot &&
			row.providerId === "tedix" &&
			row.resourceType === "project" &&
			row.connectionScope === "tenant",
	);
	if (!resource || resource.providerResourceId === agentReviewProjectId(env))
		return;
	const { grants } = await loadAppRuntimeManifest(db, app, app.revisionId);
	if (
		!grants.some(
			(grant) =>
				grant.slot === trigger.slot && grant.operations.includes("work.read"),
		) ||
		!(await appTriggerActor(db, app))
	)
		return;
	const key = `${app.organizationId}:${resource.providerResourceId}`;
	if (!reads.has(key) && reads.size >= WORK_PROJECT_LIMIT) return;
	if (!reads.has(key))
		reads.set(
			key,
			import("./os-app-work-progress").then(({ computeWorkProgress }) =>
				computeWorkProgress(db, {
					orgId: app.organizationId,
					projectId: resource.providerResourceId,
				}).catch(() => null),
			),
		);
	const progress = await reads.get(key)!;
	if (!progress) return;
	let started = 0;
	for (const item of progress.exceptions.slice(0, WORK_ITEM_LIMIT)) {
		for (const state of trigger.when) {
			if (started >= WORK_RUN_LIMIT) return;
			if (!(item.states as string[]).includes(state)) continue;
			// A new question on the same item is a new event; the same one is not.
			const executionId = await appTriggerExecutionId([
				app.gadgetId,
				trigger.id,
				"work",
				item.id,
				state,
				state === "needs_you" ? (item.interactionId ?? "") : "",
			]);
			const outcome = await fireAppTrigger(
				env,
				db,
				app,
				trigger,
				{
					trigger: trigger.id,
					kind: "work",
					firedAt: progress.readAt,
					projectId: resource.providerResourceId,
					itemId: item.id,
					title: item.title,
					state,
					interactionId: item.interactionId ?? null,
				},
				executionId,
			);
			if (outcome === "ran") started++;
			if (outcome !== "disabled") result[outcome]++;
		}
	}
}

/** Run due app schedules and deliver finished skill runs. Webhooks fire on delivery. */
export async function dispatchDueAppTriggers(
	env: Pick<
		CloudflareEnv,
		| "CORE_STORE"
		| "TEDI_SERVICE"
		| "ENVIRONMENT"
		| "SECRETS_MASTER_KEY"
		| "DESCOPE_PROJECT_ID"
		| "AGENT_REVIEW_PROJECT_ID"
	>,
	scheduledTime: number,
): Promise<AppTriggerScanResult> {
	const db = coreDb(env);
	const rows = await listTriggeredRuntimeApps(db, { limit: APP_LIMIT });
	const result: AppTriggerScanResult = {
		apps: rows.length,
		ran: 0,
		duplicate: 0,
		failed: 0,
	};
	const resources = new Map<
		string,
		Awaited<ReturnType<typeof listOsWorkspaceResources>>
	>();
	const workReads = new Map<string, Promise<WorkProgress | null>>();
	for (const { gadget, revision } of rows) {
		const app: TriggeredApp = {
			organizationId: gadget.organizationId,
			workspaceId: gadget.workspaceId,
			gadgetId: gadget.id,
			revisionId: revision.id,
			revisionCreatedAt: revision.createdAt,
			createdByKind: revision.createdByKind,
			createdById: revision.createdById,
		};
		const savedAt = utcMillis(app.revisionCreatedAt);
		for (const trigger of triggersOf(revision.manifest)) {
			try {
				if (trigger.kind === "schedule") {
					const outcome = await dispatchAppSchedule(
						env,
						db,
						app,
						trigger,
						gadget.triggerEnabled,
						scheduledTime,
					);
					if (outcome !== "disabled") result[outcome]++;
					continue;
				}
				if (trigger.kind === "work") {
					const key = `${app.organizationId}:${app.workspaceId}`;
					if (!resources.has(key))
						resources.set(
							key,
							await listOsWorkspaceResources(db, {
								organizationId: app.organizationId,
								workspaceId: app.workspaceId,
								status: "active",
								limit: 200,
							}),
						);
					await dispatchAppWork(
						env,
						db,
						app,
						trigger,
						gadget,
						resources.get(key)!,
						workReads,
						result,
					);
					continue;
				}
				let event: Record<string, JsonValue> | null = null;
				let parts: string[] = [];
				if (trigger.kind === "skill") {
					const key = `${app.organizationId}:${app.workspaceId}`;
					if (!resources.has(key))
						resources.set(
							key,
							await listOsWorkspaceResources(db, {
								organizationId: app.organizationId,
								workspaceId: app.workspaceId,
								status: "active",
								limit: 200,
							}),
						);
					const resource = resources
						.get(key)!
						.find(
							(row) =>
								row.slot === trigger.slot &&
								row.providerId === "tedix" &&
								row.resourceType === "skill",
						);
					if (!resource) continue;
					const run = await getLatestReportedSkillRun(db, {
						organizationId: app.organizationId,
						skillId: resource.providerResourceId,
						runtimeEnvironment: env.ENVIRONMENT,
						skippedResultStatuses: SKIPPED_RUN_RESULT_STATUSES,
					});
					if (!run?.completedAt || utcMillis(run.completedAt) < savedAt)
						continue;
					event = {
						trigger: trigger.id,
						kind: "skill",
						firedAt: run.completedAt,
						run: JsonValueSchema.parse({ ...run }),
					};
					parts = ["skill", run.id];
					// Preserve original receipt keys while delivering recovered executions separately.
					if (run.executionEpoch > 0)
						parts.push("epoch", String(run.executionEpoch));
				}
				if (!event) continue;
				const executionId = await appTriggerExecutionId([
					app.gadgetId,
					trigger.id,
					...parts,
				]);
				const outcome = await fireAppTrigger(
					env,
					db,
					app,
					trigger,
					event,
					executionId,
				);
				if (outcome !== "disabled") result[outcome]++;
			} catch {
				// The receipt, when one was written, already records the failure.
				result.failed++;
			}
		}
	}
	return result;
}
