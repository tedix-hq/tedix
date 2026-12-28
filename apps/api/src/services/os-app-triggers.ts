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
import { getGadgetPublisher } from "@tedix/db/queries/os-workspaces/collaboration";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	AppRuntimeArgumentsSchema,
	AppRuntimeConfigSchema,
	appTriggerEnabled,
	type AppRuntimeTrigger,
} from "@tedix/api-contract/schemas/os-app-runtime";
import {
	ROLE_PERMISSION_GRANTS,
	type Role,
} from "@tedix/auth/rbac-definitions";
import { mintWorkspaceAppSession } from "@tedix/auth/workspace-app-session";
import type { DbQueryClient } from "@tedix/db/query-client";
import { getMemberAccessByUserId } from "@tedix/db/queries/member-reads";
import { readWorkspaceSessionRole } from "@tedix/db/queries/os-workspace-access/roles";
import { getOsGadgetExecution } from "@tedix/db/queries/os-workspaces/executions";
import { getOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { getOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import {
	loadAppRuntimeRevision,
	runAppRuntimeCall,
	type AppRuntimeRevision,
} from "./os-app-runtime-code";

export const APP_TRIGGER_PRINCIPAL_KIND = "app_trigger";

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

/** Only a human publisher who still has build access can authorize a trigger. */
export async function appTriggerActor(db: Db, app: TriggeredApp) {
	const publisherId =
		app.createdByKind === "user"
			? app.createdById
			: app.createdByKind === "tedi"
				? await getGadgetPublisher(db, app)
				: undefined;
	if (!publisherId) return;
	const member = await getMemberAccessByUserId(
		db,
		app.organizationId,
		publisherId,
	);
	return member?.status === "active" &&
		(await readWorkspaceSessionRole(db, app.workspaceId, publisherId)) ===
			"build"
		? { ...member, publisherId }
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
					actorUserId: actor.publisherId,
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
			actorUserId: actor?.publisherId ?? null,
		},
		executionId: input.executionId,
		recordBeforeCalling: input.trigger.kind === "schedule",
	});
}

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
	const triggers = (input.code.config.triggers ?? []).filter(
		(trigger) =>
			trigger.kind === "interaction" && trigger.methods.includes(input.method),
	);
	const result = await runAppRuntimeCall(env, db, {
		...input,
		// The follow-up work names this call, so its receipt has to exist.
		declaredRead: input.declaredRead && triggers.length === 0,
		executionId: callId,
		waitUntil,
	});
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
