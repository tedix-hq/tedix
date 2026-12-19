import { ORPCError } from "@orpc/server";
import type { WidgetEvent } from "@tedix/api-contract/schemas/app-analytics-schemas";
import {
	getOrganizationIdsForApps,
	trackWidgetEvents,
} from "@tedix/db/queries/analytics";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { resolveActiveProviderInstallationForOutcome } from "@tedix/db/queries/provider-installations";
import type { NewWidgetEvent } from "@tedix/db/schema/analytics";
import { toJsonRecord } from "@tedix/db/utils/json";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { requireOrgId } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withServiceAuth } from "../orpc-forwarded-identity";
import { analyticsOs, authedAnalyticsOs } from "./analytics/implementer";

export const trackEmbeddedWidgetLifecycleProcedure =
	analyticsOs.trackEmbeddedWidgetLifecycle
		.use(withServiceAuth)
		.handler(async ({ input, context }) => {
			const customerOrganizationId = context.headers.get("X-Tedix-Org-Id");
			const primaryTediId = context.headers.get("X-Tedix-Tedi-Id");
			if (!customerOrganizationId || !primaryTediId)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Embedded authority is required",
				);
			const installation = await resolveActiveProviderInstallationForOutcome(
				context.db,
				{ ...input, customerOrganizationId, primaryTediId },
			);
			if (!installation)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Embedded installation is unavailable",
				);
			const provider = await getOrganizationById(
				context.db,
				installation.providerOrganizationId,
			);
			if (
				provider?.metadata?.tediWidget?.analyticsEnabled !== true ||
				!context.env.WIDGET_ANALYTICS
			)
				return { accepted: 0 };
			for (const event of input.events) {
				const name =
					event.milestone === "submitted"
						? "message_submitted"
						: event.milestone === "first_text"
							? "first_token"
							: event.milestone === "rendered" && event.outcome === "succeeded"
								? "answer_completed"
								: event.milestone === "failed"
									? event.outcome === "cancelled"
										? "answer_cancelled"
										: "answer_failed"
									: event.milestone === "ready" || event.milestone === "session"
										? "performance"
										: "client_turn_milestone";
				context.env.WIDGET_ANALYTICS.writeDataPoint({
					blobs: [
						name,
						event.milestone === "ready" || event.milestone === "session"
							? event.milestone
							: (event.phase ?? ""),
						event.outcome ?? "",
						installation.providerOrganizationId,
						String(context.env.GIT_SHA || "unknown").slice(0, 64),
						event.errorCode ?? "",
						"embedded_widget",
						event.milestone,
						installation.id,
						installation.allowedOrigin,
					],
					doubles: [event.durationMs],
					indexes: [installation.providerOrganizationId],
				});
			}
			return { accepted: input.events.length };
		});

export const trackWidgetLifecycleProcedure =
	authedAnalyticsOs.trackWidgetLifecycle
		.use(AUTHZ.analyticsRead)
		.handler(async ({ input, context }) => {
			const organizationId = requireOrgId(
				context,
				"widget lifecycle analytics",
			);
			if (!context.env.WIDGET_ANALYTICS) return { accepted: 0 };
			for (const event of input.events) {
				context.env.WIDGET_ANALYTICS.writeDataPoint({
					blobs: [
						event.event,
						event.phase ?? "",
						event.outcome ?? "",
						organizationId,
						String(context.env.GIT_SHA || "unknown").slice(0, 64),
						event.code ?? "",
						event.surface ?? "",
						event.milestone ?? "",
					],
					doubles: [event.durationMs ?? 0],
					indexes: [organizationId],
				});
				if (event.event === "client_turn_milestone") {
					console.info("client_turn_milestone", {
						eventId: event.eventId ?? null,
						organizationId,
						surface: event.surface ?? "native_os",
						milestone: event.milestone ?? null,
						durationMs: event.durationMs ?? 0,
						conversationId: event.conversationId ?? null,
						runId: event.runId ?? null,
						traceId: event.traceId ?? event.runId ?? null,
						outcome: event.outcome ?? null,
					});
				}
			}
			return { accepted: input.events.length };
		});

/**
 * Contract-based trackWidgetEvents procedure implementation
 * Internal endpoint - tagged: ['analytics', 'internal']
 *
 * SECURITY: Uses service auth - called from MCP server
 */
export const trackWidgetEventsProcedure = analyticsOs.trackWidgetEvents
	.use(withServiceAuth)
	.handler(async ({ input, context }) => {
		const { db } = context;

		// Defense-in-depth: when caller supplies expectedAppId (e.g. MCP Worker
		// passing its subdomain-pinned agent.appId), reject any event whose appId
		// doesn't match. Prevents an internal service-binding caller from
		// attributing events to apps they don't represent.
		if (input.expectedAppId) {
			const mismatches = input.events.filter(
				(e) => e.appId !== input.expectedAppId,
			);
			if (mismatches.length > 0) {
				console.warn(
					`[Analytics] Rejected ${mismatches.length}/${input.events.length} events: appId mismatch (expected ${input.expectedAppId})`,
				);
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Event appId does not match expectedAppId",
				);
			}
		}

		try {
			const resolvedEvents = await resolveWidgetEventsWithOrgIds(input.events, {
				resolveAppIds: (appIds) => getOrganizationIdsForApps(db, appIds),
			});
			await trackWidgetEvents(db, resolvedEvents);
			return { success: true, tracked: input.events.length };
		} catch (error) {
			if (error instanceof ORPCError) throw error;
			console.error("[Analytics] Failed to track widget events", {
				exception: safeExceptionTopology(error),
			});
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Failed to track widget events",
			);
		}
	});

async function resolveWidgetEventsWithOrgIds(
	events: WidgetEvent[],
	helpers: {
		resolveAppIds: (appIds: string[]) => Promise<Map<string, string>>;
	},
): Promise<NewWidgetEvent[]> {
	const missingAppIds = Array.from(
		new Set(
			events
				.filter((event) => !event.organizationId)
				.map((event) => event.appId),
		),
	);

	const orgIdMap = new Map<string, string>();
	if (missingAppIds.length > 0) {
		const resolvedMap = await helpers.resolveAppIds(missingAppIds);
		for (const [appId, organizationId] of resolvedMap.entries()) {
			orgIdMap.set(appId, organizationId);
		}
	}

	return events.map((event) => {
		const organizationId =
			event.organizationId ?? orgIdMap.get(event.appId) ?? null;

		if (!organizationId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Missing organizationId for widget event (appId: ${event.appId})`,
			);
		}

		return {
			...event,
			organizationId,
			metadata:
				event.metadata === undefined ? undefined : toJsonRecord(event.metadata),
		};
	});
}
