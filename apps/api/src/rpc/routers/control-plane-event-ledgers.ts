import { isPlatformPrincipal } from "@tedix/auth/types";
import { getLogStores } from "@tedix/db/log-stores";
import { getActiveSystemPolicyDefinition } from "@tedix/db/queries/control-plane/system-policy";
import {
	EVENT_LEDGER_PILOT_POLICY,
	eventLedgerCutoffProblem,
} from "@tedix/db/queries/event-ledger-archive/policy";
import {
	copyEventLedgerPage,
	EventLedgerArchiveError,
	readEventLedgerParity,
	restoreEventLedgerPage,
} from "@tedix/db/queries/event-ledger-archive/staging";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { authedOs } from "./control-plane-implementer";

/**
 * Event-ledger staging pilot (`queries/event-ledger-archive/staging.ts`). Parity is
 * read-only for any organization. Copy and restore write only for the
 * organization the ownerless system policy selects, so clearing that policy
 * switches the pilot off. Nothing here deletes a core row.
 */
export const stageEventLedgerProcedure = authedOs.stageEventLedger
	.use(AUTHZ.platformAdmin)
	.handler(async ({ input, context }) => {
		if (!isPlatformPrincipal(context))
			throw createError(ErrorCodes.FORBIDDEN, "Platform operator required");
		const core = context.db;
		const stores = getLogStores(core);
		const partitions = (stores?.partitions ?? []).map(({ db }) => db);
		if (!stores?.logs || !partitions.length)
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"The LOGS_DB writer is not configured",
			);
		const logs = stores.logs;
		const scope = {
			table: input.table,
			organizationId: input.organizationId,
			before: input.before,
			after: input.after,
		};
		if (input.action === "parity") {
			const result = await readEventLedgerParity(
				core,
				partitions,
				scope,
				input.carry,
			);
			return { action: "parity" as const, ...result };
		}
		const definition = await getActiveSystemPolicyDefinition(
			core,
			EVENT_LEDGER_PILOT_POLICY,
		);
		if (definition?.[EVENT_LEDGER_PILOT_POLICY] !== input.organizationId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"The event-ledger pilot is not enabled for this organization",
			);
		try {
			let result;
			if (input.action === "copy") {
				const problem = eventLedgerCutoffProblem(
					input.table,
					input.before,
					new Date(),
				);
				if (problem) throw createError(ErrorCodes.BAD_REQUEST, problem);
				result = {
					action: "copy" as const,
					...(await copyEventLedgerPage(
						core,
						logs,
						partitions.filter((partition) => partition !== logs),
						scope,
					)),
				};
			} else {
				result = {
					action: "restore" as const,
					...(await restoreEventLedgerPage(
						core,
						partitions,
						scope,
						input.dryRun,
					)),
				};
			}
			if (input.action === "copy" || !input.dryRun) {
				const actor = auditActor(context);
				await emitAuditEvent(core, {
					organizationId: input.organizationId,
					actorId: actor.actorId,
					actorType: actor.actorType,
					action: `event_ledger.${input.action}`,
					resourceType: "event_ledger",
					resourceId: input.table,
					metadata: {
						...actor.actorMetadata,
						before: input.before,
						after: input.after ?? null,
						result,
					},
					ipAddress: context.headers.get("CF-Connecting-IP"),
					userAgent: context.headers.get("User-Agent"),
				});
			}
			return result;
		} catch (error) {
			if (error instanceof EventLedgerArchiveError)
				throw createError(ErrorCodes.CONFLICT, error.message);
			throw error;
		}
	});
