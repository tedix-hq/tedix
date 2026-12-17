/**
 * Triggers for workspace apps: interactions, schedules, signed webhooks,
 * finished skill runs and Work that is stuck or waiting call a named method with its own execution receipt.
 *
 * Triggers are data in the app's manifest (`config.triggers`). Each event runs
 * through the same host call as a click (`runAppRuntimeCall`), so it lands in
 * the app's Runs with its receipt. The machine session carries the app's
 * grants and acts for the person who saved the current revision: the
 * capability endpoint re-checks that person's live access on every resource
 * call, so a trigger can never do more than its author could, and an author
 * who left the organization cannot invoke even app-local mutations.
 *
 * Every event derives its receipt id from what happened (fire time, skill run
 * id, signed webhook delivery, Work item and state), so a repeat is recognised and skipped.
 */
import { readTextCapped } from "@tedix/worker-kit/capped-body";
import type { Context } from "hono";
import {
	JsonValueSchema,
	type JsonValue,
} from "@tedix/api-contract/schemas/common";
import {
	AppRuntimeArgumentsSchema,
	AppRuntimeConfigSchema,
	appTriggerDefinition,
	appTriggerEnabled,
	type AppTriggerChoice,
	type AppRuntimeTrigger,
} from "@tedix/api-contract/schemas/os-app-runtime";
import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";
import { mintWorkspaceAppSession } from "@tedix/auth/workspace-app-session";
import { ROLE_PERMISSION_GRANTS, type Role } from "@tedix/auth/rbac";
import { coreDb, coreQueryDb } from "@tedix/db/core-store/scope";
import { type DbQueryClient } from "@tedix/db/query-client";
import { agentReviewProjectId } from "./agent-review-config";
import { getMemberAccessByUserId } from "@tedix/db/queries/member-reads";
import { getOsGadgetExecution } from "@tedix/db/queries/os-workspaces/executions";
import { getOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import { getOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import {
	listTriggeredRuntimeApps,
	setOsAppScheduleNextRun,
} from "@tedix/db/queries/os-workspaces/app-triggers";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { getLatestReportedSkillRun } from "@tedix/db/queries/skill-runs/reports";
import {
	loadAppRuntimeManifest,
	loadAppRuntimeRevision,
	runAppRuntimeCall,
	type AppRuntimeRevision,
} from "./os-app-runtime-code";
import { readWorkspaceSessionRole } from "@tedix/db/queries/os-workspace-access";
import { SKIPPED_RUN_RESULT_STATUSES } from "./workspace-schedules";

export const APP_TRIGGER_PRINCIPAL_KIND = "app_trigger";
/** The platform tick that checks schedules and skill results runs every two minutes. */
const APP_TRIGGER_TICK_MS = 120_000;
/** A signed webhook delivery older or newer than this is refused. */
export const APP_TRIGGER_WEBHOOK_SKEW_SECONDS = 300;
const APP_LIMIT = 200;
/** Work projects one scan reads, shared by every work trigger bound to them. */
const WORK_PROJECT_LIMIT = 20;
/** Work items one trigger looks at per scan, and how many it may start. */
const WORK_ITEM_LIMIT = 100;
const WORK_RUN_LIMIT = 10;
const WEBHOOK_BODY_LIMIT = 60_000;

type Db = DbQueryClient;

export interface TriggeredApp {
	organizationId: string;
	workspaceId: string;
	gadgetId: string;
	revisionId: string;
	/** When the current revision was saved; events before it never fire. */
	revisionCreatedAt: string;
	createdByKind: string;
	createdById: string;
}

async function hmacHex(key: string, message: string): Promise<string> {
	const imported = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(key),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign(
		"HMAC",
		imported,
		new TextEncoder().encode(message),
	);
	return Array.from(new Uint8Array(signature), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

/** A UUID-shaped receipt id derived from the event, so the same event runs once. */
export async function appTriggerExecutionId(parts: string[]): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(parts.join("\n")),
	);
	const hex = Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The signing secret of one webhook trigger; renaming the trigger rotates it. */
export function appTriggerWebhookSecret(
	masterKey: string,
	scope: { organizationId: string; gadgetId: string; triggerId: string },
): Promise<string> {
	if (!masterKey) throw new Error("App trigger signing unavailable");
	return hmacHex(
		masterKey,
		`tedix:app-trigger-webhook:v1:${scope.organizationId}:${scope.gadgetId}:${scope.triggerId}`,
	);
}

export function appTriggerWebhookPath(scope: {
	organizationId: string;
	gadgetId: string;
	triggerId: string;
}): string {
	return `/webhooks/app-triggers/${encodeURIComponent(scope.organizationId)}/${scope.gadgetId}/${scope.triggerId}`;
}

/** SQLite `datetime('now')` text is UTC without a zone; read it as UTC. */
function utcMillis(value: string): number {
	return Date.parse(/T/.test(value) ? value : `${value.replace(" ", "T")}Z`);
}

export function triggersOf(manifestText: string): AppRuntimeTrigger[] {
	try {
		const manifest = JSON.parse(manifestText) as { config?: unknown };
		const config = AppRuntimeConfigSchema.safeParse(manifest.config);
		return config.success ? (config.data.triggers ?? []) : [];
	} catch {
		return [];
	}
}

/**
 * Run one trigger event. Returns `duplicate` when the event already has a
 * receipt. A failed call is recorded as a failed run and is not retried.
 */
export async function fireAppTrigger(
	env: Pick<
		CloudflareEnv,
		"TEDI_SERVICE" | "ENVIRONMENT" | "SECRETS_MASTER_KEY"
	>,
	db: Db,
	app: TriggeredApp,
	trigger: AppRuntimeTrigger,
	event: Record<string, JsonValue>,
	executionId: string,
): Promise<"ran" | "duplicate" | "disabled"> {
	const gadget = await getOsGadget(db, app);
	if (
		!gadget ||
		gadget.status !== "active" ||
		gadget.workspaceId !== app.workspaceId ||
		gadget.currentRevisionId !== app.revisionId ||
		!appTriggerEnabled(trigger, gadget.triggerEnabled) ||
		(trigger.kind === "schedule" &&
			gadget.triggerEnabled[trigger.id]?.nextRunAt !== event.firedAt)
	)
		return "disabled";
	if (
		await getOsGadgetExecution(db, {
			organizationId: app.organizationId,
			executionId,
		})
	)
		return "duplicate";
	await invokeAppTrigger(env, db, app, {
		principal: {
			kind: APP_TRIGGER_PRINCIPAL_KIND,
			id: `${app.gadgetId}:${trigger.id}`,
		},
		method: trigger.method,
		args: [...(trigger.args ?? []), event],
		trigger: { id: trigger.id, kind: trigger.kind },
		executionId,
	});
	return "ran";
}

/**
 * The person a trigger acts for: the author of the current revision while they
 * are an active member with build access to the workspace. Undefined once they
 * have left, so nothing runs with their authority.
 */
async function appTriggerActor(db: Db, app: TriggeredApp) {
	const member =
		app.createdByKind === "user"
			? await getMemberAccessByUserId(db, app.organizationId, app.createdById)
			: undefined;
	return member?.status === "active" &&
		(await readWorkspaceSessionRole(db, app.workspaceId, app.createdById)) ===
			"build"
		? member
		: undefined;
}

export async function invokeAppTrigger(
	env: Pick<
		CloudflareEnv,
		"TEDI_SERVICE" | "ENVIRONMENT" | "SECRETS_MASTER_KEY"
	>,
	db: Db,
	app: TriggeredApp,
	input: {
		principal: { kind: string; id: string };
		method: string;
		args: JsonValue[];
		trigger: Record<string, JsonValue>;
		connectionSlot?: string;
		executionId: string;
	},
) {
	const code = await loadAppRuntimeRevision(db, app, app.revisionId);
	if (
		input.connectionSlot &&
		!code.grants.some(
			(grant) =>
				grant.slot === input.connectionSlot &&
				grant.operations.includes("connections.call"),
		)
	)
		throw new Error("App revision has no grant for the subscribed connection");
	const actor = await appTriggerActor(db, app);
	// `use` can mutate app-local storage. A revoked author must not run code.
	const role = actor ? "build" : "viewer";
	const session = await mintWorkspaceAppSession(env.SECRETS_MASTER_KEY, {
		organizationId: app.organizationId,
		workspaceId: app.workspaceId,
		gadgetId: app.gadgetId,
		revisionId: app.revisionId,
		revision: code.revision,
		principal: input.principal,
		role,
		grants: actor ? code.grants : [],
		...(actor
			? {
					actorUserId: app.createdById,
					actorPermissions: [
						...(ROLE_PERMISSION_GRANTS[actor.role as Role] ?? []),
					],
				}
			: {}),
		codeDigest: code.digest,
		config: code.config,
		compatibilityDate: code.compatibilityDate,
	});
	await runAppRuntimeCall(env, db, {
		organizationId: app.organizationId,
		workspaceId: app.workspaceId,
		gadgetId: app.gadgetId,
		revisionId: app.revisionId,
		code,
		role,
		session: session.token,
		method: input.method,
		args: AppRuntimeArgumentsSchema.parse(input.args),
		createdBy: { kind: "service", id: `app-trigger:${input.trigger.id}` },
		policy: {
			trigger: input.trigger,
			actorUserId: actor ? app.createdById : null,
		},
		executionId: input.executionId,
		recordBeforeCalling: input.trigger.kind === "schedule",
	});
}

export type AppTriggerScanResult = {
	apps: number;
	ran: number;
	duplicate: number;
	failed: number;
};

/** Complete the caller's durable save before starting owner-authorized follow-up work. */
export async function runInteractiveAppCall(
	env: Pick<
		CloudflareEnv,
		"TEDI_SERVICE" | "ENVIRONMENT" | "SECRETS_MASTER_KEY"
	>,
	db: Db,
	input: Parameters<typeof runAppRuntimeCall>[2] & {
		code: Pick<AppRuntimeRevision, "config">;
	},
	waitUntil?: (work: Promise<unknown>) => void,
): Promise<JsonValue> {
	const callId = input.executionId ?? crypto.randomUUID();
	const result = await runAppRuntimeCall(env, db, {
		...input,
		executionId: callId,
		waitUntil,
	});
	const triggers = (input.code.config.triggers ?? []).filter(
		(trigger) =>
			trigger.kind === "interaction" && trigger.methods.includes(input.method),
	);
	if (triggers.length === 0) return result;
	const work = (async () => {
		const [gadget, revision, workspace] = await Promise.all([
			getOsGadget(db, input),
			getOsGadgetRevision(db, input),
			getOsWorkspace(db, input),
		]);
		if (
			gadget?.status !== "active" ||
			workspace?.status !== "active" ||
			gadget.workspaceId !== input.workspaceId ||
			gadget.currentRevisionId !== input.revisionId ||
			revision?.gadgetId !== input.gadgetId
		)
			return;
		for (const trigger of triggers) {
			const executionId = await appTriggerExecutionId([
				input.gadgetId,
				trigger.id,
				"interaction",
				callId,
			]);
			await fireAppTrigger(
				env,
				db,
				{
					organizationId: input.organizationId,
					workspaceId: input.workspaceId,
					gadgetId: input.gadgetId,
					revisionId: input.revisionId,
					revisionCreatedAt: revision.createdAt,
					createdByKind: revision.createdByKind,
					createdById: revision.createdById,
				},
				trigger,
				{
					trigger: trigger.id,
					kind: "interaction",
					firedAt: new Date().toISOString(),
					callId,
					method: input.method,
				},
				executionId,
			);
		}
	})().catch(() => {
		// The original save stays successful; an app's durable pending queue can retry.
		console.warn("app.interaction.failed", {
			gadgetId: input.gadgetId,
			callId,
		});
	});
	if (waitUntil) waitUntil(work);
	else await work;
	return result;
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
		| "DB"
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

function timingSafeEqual(left: string, right: string): boolean {
	if (left.length !== right.length) return false;
	let diff = 0;
	for (let index = 0; index < left.length; index++)
		diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
	return diff === 0;
}

/**
 * `POST /webhooks/app-triggers/:orgId/:gadgetId/:triggerId`. The sender signs
 * `<timestamp>.<raw body>` with the trigger's secret (HMAC-SHA256, hex) and
 * sends `X-Tedix-Timestamp` (Unix seconds) and `X-Tedix-Signature:
 * sha256=<hex>`. Anything unverifiable answers 401 without saying why.
 */
export async function handleAppTriggerWebhook(
	c: Context<{ Bindings: CloudflareEnv }>,
): Promise<Response> {
	const organizationId = c.req.param("orgId") ?? "";
	const gadgetId = c.req.param("gadgetId") ?? "";
	const triggerId = c.req.param("triggerId") ?? "";
	const denied = () => c.json({ error: "Invalid signature" }, 401);
	const timestamp = c.req.header("x-tedix-timestamp") ?? "";
	const signature = c.req.header("x-tedix-signature") ?? "";
	const seconds = Number(timestamp);
	if (
		!/^\d{1,12}$/.test(timestamp) ||
		!/^sha256=[0-9a-f]{64}$/.test(signature) ||
		Math.abs(Date.now() / 1000 - seconds) > APP_TRIGGER_WEBHOOK_SKEW_SECONDS
	)
		return denied();
	// The signature needs the body, so cap the read itself: nothing here has
	// been authenticated yet.
	const body = await readTextCapped(c.req.raw, WEBHOOK_BODY_LIMIT);
	if (body === null) return c.json({ error: "Payload too large" }, 413);
	const expected = await appTriggerWebhookSecret(c.env.SECRETS_MASTER_KEY, {
		organizationId,
		gadgetId,
		triggerId,
	}).then((secret) => hmacHex(secret, `${timestamp}.${body}`));
	if (!timingSafeEqual(signature, `sha256=${expected}`)) return denied();
	const db = coreQueryDb(c.env);
	const gadget = await getOsGadget(db, { organizationId, gadgetId });
	const revision = gadget?.currentRevisionId
		? await getOsGadgetRevision(db, {
				organizationId,
				revisionId: gadget.currentRevisionId,
			})
		: undefined;
	const workspace = gadget
		? await getOsWorkspace(db, {
				organizationId,
				workspaceId: gadget.workspaceId,
			})
		: undefined;
	const trigger = revision
		? triggersOf(revision.manifest).find(
				(candidate) =>
					candidate.kind === "webhook" && candidate.id === triggerId,
			)
		: undefined;
	if (
		!gadget ||
		gadget.status !== "active" ||
		workspace?.status !== "active" ||
		!revision ||
		revision.gadgetId !== gadget.id ||
		!trigger
	)
		return denied();
	let payload: JsonValue = null;
	if (body.length > 0) {
		try {
			payload = JsonValueSchema.parse(JSON.parse(body));
		} catch {
			return c.json({ error: "Body must be JSON" }, 400);
		}
	}
	const executionId = await appTriggerExecutionId([
		gadget.id,
		trigger.id,
		"webhook",
		timestamp,
		signature,
	]);
	try {
		const outcome = await fireAppTrigger(
			c.env,
			db,
			{
				organizationId,
				workspaceId: gadget.workspaceId,
				gadgetId: gadget.id,
				revisionId: revision.id,
				revisionCreatedAt: revision.createdAt,
				createdByKind: revision.createdByKind,
				createdById: revision.createdById,
			},
			trigger,
			{
				trigger: trigger.id,
				kind: "webhook",
				firedAt: new Date(seconds * 1000).toISOString(),
				body: payload,
			},
			executionId,
		);
		// Tell the sender plainly that nothing ran, rather than a 200.
		if (outcome === "disabled")
			return c.text("This trigger is switched off.", 409);
		return c.json({ runId: executionId, status: outcome });
	} catch {
		return c.json({ runId: executionId, status: "failed" }, 502);
	}
}
