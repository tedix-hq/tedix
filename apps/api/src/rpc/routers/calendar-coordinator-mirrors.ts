import * as ledger from "@tedix/db/queries/calendar-coordinator";
import type { Configuration } from "../../services/calendar-coordinator/types";
import { createError, ErrorCodes } from "../orpc";

function routeIdentity(calendars: Configuration["calendars"]) {
	return JSON.stringify(
		calendars.map((route) => [
			route.key,
			route.providerId,
			route.connectionScope,
			route.connectionInstanceId,
			route.calendarId,
			route.workspaceResourceId,
		]),
	);
}

export async function assertCalendarLedgerAllowsEdit(
	db: Parameters<typeof ledger.listCalendarCoordinatorMutations>[0],
	scope: Parameters<typeof ledger.listCalendarCoordinatorMutations>[1],
	priorRoutes: Configuration["calendars"],
	nextRoutes: Configuration["calendars"],
) {
	const pending = await ledger.listCalendarCoordinatorMutations(db, scope);
	if (pending.some((m) => m.state === "intent" || m.state === "uncertain"))
		throw createError(
			ErrorCodes.CONFLICT,
			"Recover uncertain provider writes before editing the configuration",
		);
	if (
		routeIdentity(priorRoutes) !== routeIdentity(nextRoutes) &&
		(await ledger.listCalendarCoordinatorMirrors(db, scope)).length
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"Compensate owned blockers before rebinding calendar accounts or removing routes",
		);
}
