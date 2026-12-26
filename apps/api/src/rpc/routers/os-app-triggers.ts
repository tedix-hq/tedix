import {
	appTriggerDefinition,
	appTriggerEnabled,
} from "@tedix/api-contract/schemas/os-app-runtime";
import { getOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import {
	setOsAppTriggerEnabled,
	lastOsAppTriggerRuns,
} from "@tedix/db/queries/os-workspaces/app-triggers";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { createError, ErrorCodes } from "../orpc";
import { queryDb } from "./workspace-request-context";
import { requireBuilder } from "./os-app-drafts";
import { author, load, read } from "./os-app-runtime-shared";

export const listTriggers = read.listTriggers.handler(
	async ({ context, input }) => {
		const scope = await requireBuilder(context, input);
		const [code, gadget, runs] = await Promise.all([
			load(context, scope),
			getOsGadget(queryDb(context), scope),
			lastOsAppTriggerRuns(queryDb(context), scope),
		]);
		if (!gadget) throw createError(ErrorCodes.NOT_FOUND, "App not found");
		return {
			items: (code.config.triggers ?? []).map((trigger) => ({
				trigger,
				enabled: appTriggerEnabled(trigger, gadget.triggerEnabled),
				lastRunAt:
					runs.find(
						(run) =>
							run.triggerId === trigger.id && run.triggerKind === trigger.kind,
					)?.lastRunAt ?? null,
			})),
		};
	},
);
export const setTriggerEnabled = author.setTriggerEnabled.handler(
	async ({ context, input }) => {
		const scope = await requireBuilder(context, input);
		if (context.authType !== "user")
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only a person can switch automatic runs on or off",
			);
		const code = await load(context, scope);
		const trigger = code.config.triggers?.find(
			(candidate) => candidate.id === input.triggerId,
		);
		if (!trigger)
			throw createError(ErrorCodes.NOT_FOUND, "Automatic run not found");
		const updated = await setOsAppTriggerEnabled(queryDb(context), {
			...scope,
			triggerId: input.triggerId,
			enabled: input.enabled,
			definition: appTriggerDefinition(trigger),
			cron: trigger.kind === "schedule" ? trigger.cron : undefined,
		});
		if (!updated)
			throw createError(
				ErrorCodes.CONFLICT,
				"The app changed. Refresh and try again.",
			);
		const { actorId, actorType } = auditActor(context);
		await emitAuditEvent(context.db, {
			organizationId: scope.organizationId,
			actorId,
			actorType,
			action: "os_app.trigger_enabled_changed",
			resourceType: "os_gadget",
			resourceId: scope.gadgetId,
			metadata: {
				gadgetId: scope.gadgetId,
				triggerId: input.triggerId,
				enabled: input.enabled,
			},
		});
		return { enabled: input.enabled };
	},
);
export const triggerWebhook = author.triggerWebhook.handler(
	async ({ context, input }) => {
		const scope = await requireBuilder(context, input);
		const code = await load(context, scope);
		if (
			!code.config.triggers?.some(
				(trigger) =>
					trigger.kind === "webhook" && trigger.id === input.triggerId,
			)
		)
			throw createError(ErrorCodes.NOT_FOUND, "Webhook trigger not found");
		const { appTriggerWebhookPath, appTriggerWebhookSecret } =
			await import("../../services/os-app-trigger-webhook");
		const target = {
			organizationId: scope.organizationId,
			gadgetId: scope.gadgetId,
			triggerId: input.triggerId,
		};
		const webhook = {
			url: new URL(
				appTriggerWebhookPath(target),
				context.env.API_URL,
			).toString(),
			secret: await appTriggerWebhookSecret(
				context.env.SECRETS_MASTER_KEY,
				target,
			),
		};
		const { actorId, actorType } = auditActor(context);
		await emitAuditEvent(context.db, {
			organizationId: scope.organizationId,
			actorId,
			actorType,
			action: "os_app.trigger_webhook_secret_issued",
			resourceType: "os_gadget",
			resourceId: scope.gadgetId,
			metadata: { gadgetId: scope.gadgetId, triggerId: input.triggerId },
		});
		return webhook;
	},
);
