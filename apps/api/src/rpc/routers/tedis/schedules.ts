/**
 * Tedis Router — Runtime schedule read.
 *
 * Org-scoped operator visibility into a tedi's Agents-SDK scheduler
 * (`cf_agents_schedules` inside the Agent-runtime Durable Object), which is
 * where cron jobs that fire skill workflows live. Reads the runtime's
 * operator-only `GET /__admin/schedules` endpoint through the same
 * service-binding + admin-token path as recovery diag (`agentAdminFetch`).
 *
 * Fail-soft by contract: authz failures (org mismatch, unknown tedi) still
 * throw, but a wedged/unreachable runtime returns `{ schedules: [], warning }`
 * so the Tedix OS schedule route renders instead of erroring.
 */

import type {
	TediSchedule,
	TediScheduleListResponse,
} from "@tedix/api-contract/schemas/tedi";
import { listProviderEventSubscriptions } from "@tedix/db/queries/provider-events";
import { listAppsReferencingConnectionProvider } from "@tedix/db/queries/app-reference-maintenance";
import { listConnectionInstances } from "@tedix/db/queries/connection-instances";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { getAppByIdForOrganization } from "@tedix/db/queries/app-records";
import { readAppMcpConfig } from "@tedix/db/queries/catalog/app-mcp-config";
import { listSkillSchedules } from "@tedix/db/queries/skill-schedules/reads";
import { excludedAgentReviewProjectId } from "../../../services/agent-review-access";
import { scheduleWithLocalSlots } from "../../../services/workspace-schedules";
import { eventArgumentsReadback } from "../../../services/provider-events/types";
import { registerSubscription } from "../../../services/provider-events/subscriptions";
import { createError, ErrorCodes } from "../../orpc";
import { withAuthorization } from "../../orpc-authorization";
import { chatWorkspaceId } from "../kernel/conversation-ids";
import { agentAdminFetch } from "./runtime-admin";
import {
	authedTedisOs,
	requireTediAccess,
	sanitizeProvisioningError,
} from "./helpers";

/** Timeout for the runtime schedules read (matches the recovery diag read). */
const SCHEDULES_TIMEOUT_MS = 10_000;

const SCHEDULE_KINDS = new Set<TediSchedule["kind"]>(["cron", "every", "at"]);

/**
 * Map the runtime's `GET /__admin/schedules` JSON body to the contract shape.
 * Pure (no HTTP/DB) so the fail-soft paths are unit-testable: an unexpected
 * payload yields an empty list + warning, unrecognized rows are skipped and
 * counted, and a partial-read `error` from the DO is surfaced as a warning.
 */
export function parseRuntimeSchedules(json: unknown): TediScheduleListResponse {
	const body = json as {
		ok?: unknown;
		schedules?: unknown;
		error?: unknown;
	} | null;
	if (!body || body.ok !== true || !Array.isArray(body.schedules)) {
		return {
			schedules: [],
			warning: "Runtime returned an unexpected schedules payload",
		};
	}

	const schedules: TediSchedule[] = [];
	let skipped = 0;
	for (const raw of body.schedules) {
		const item =
			raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
		const id = typeof item?.id === "string" && item.id ? item.id : null;
		const kind =
			typeof item?.kind === "string" &&
			SCHEDULE_KINDS.has(item.kind as TediSchedule["kind"])
				? (item.kind as TediSchedule["kind"])
				: null;
		if (!item || !id || !kind) {
			skipped += 1;
			continue;
		}
		schedules.push({
			id,
			callback: typeof item.callback === "string" ? item.callback : "unknown",
			name: typeof item.name === "string" ? item.name : null,
			kind,
			expr: typeof item.expr === "string" ? item.expr : null,
			everyMs: typeof item.everyMs === "number" ? item.everyMs : null,
			message: typeof item.message === "string" ? item.message : null,
			sessionTarget:
				typeof item.sessionTarget === "string" ? item.sessionTarget : null,
			nextRunAt: typeof item.nextRunAt === "string" ? item.nextRunAt : null,
		});
	}

	const warnings: string[] = [];
	if (typeof body.error === "string" && body.error) {
		warnings.push(`Partial read: ${body.error}`);
	}
	if (skipped > 0) {
		warnings.push(
			`Skipped ${skipped} unrecognized schedule ${skipped === 1 ? "row" : "rows"}`,
		);
	}
	return {
		schedules,
		...(warnings.length > 0 ? { warning: warnings.join("; ") } : {}),
	};
}

/**
 * Fold an `agentAdminFetch` result into the fail-soft contract response.
 * Unreachable runtime / non-2xx → empty list + warning (never a throw).
 * Error text is sanitized so internal URLs/hosts never reach org operators.
 */
export function schedulesFromAdminFetch(
	result: { ok: boolean; status: number; json: unknown } | { error: string },
): TediScheduleListResponse {
	if ("error" in result) {
		return {
			schedules: [],
			warning: `Runtime unreachable: ${sanitizeProvisioningError(new Error(result.error))}`,
		};
	}
	if (!result.ok) {
		return {
			schedules: [],
			warning: `Runtime returned status ${result.status}`,
		};
	}
	return parseRuntimeSchedules(result.json);
}

/**
 * GET /tedis/{tediId}/schedules — org-scoped, read-only.
 * `requireTediAccess` enforces org ownership (or platform-admin) before any
 * runtime call; the runtime endpoint itself is service-binding/admin-token
 * gated and never publicly reachable.
 */
export const listSchedulesProcedure = authedTedisOs.listSchedules
	.use(withAuthorization("tedis:read", "apps:read", "tedis:read"))
	.handler(async ({ input, context }) => {
		const tedi = await requireTediAccess(context, input.tediId);
		// A schedule whose params name the private review project makes the
		// review guard refuse the whole list; leave it out for callers without
		// access, matching skills/listWorkflowSchedules.
		const excludeParamsReferenceId = await excludedAgentReviewProjectId(
			context,
			tedi.organizationId,
		);
		const [runtimeResult, skillSchedules, subscriptions] = await Promise.all([
			agentAdminFetch(context, tedi, "/__admin/schedules", {
				method: "GET",
				timeoutMs: SCHEDULES_TIMEOUT_MS,
			}),
			listSkillSchedules(context.db, tedi.organizationId, {
				tediId: input.tediId,
				limit: 200,
				...(excludeParamsReferenceId ? { excludeParamsReferenceId } : {}),
			}),
			listProviderEventSubscriptions(context.db, tedi.organizationId, {
				tediId: input.tediId,
			}),
		]);
		return {
			...schedulesFromAdminFetch(runtimeResult),
			skillSchedules: skillSchedules.map(scheduleWithLocalSlots),
			eventTriggers: subscriptions.map((row) => ({
				id: row.id,
				adapter: row.adapter,
				providerId: row.providerId,
				connectionInstanceId: row.connectionInstanceId,
				resourceKey: row.resourceKey,
				skillId: row.skillId,
				skillRevision: row.skillRevision,
				pullRequestOpenedOnly:
					row.adapter === "github_webhook" &&
					row.eventArguments?.pullRequestOpenedOnly === true,
				mcpAppId: row.mcpAppId,
				...eventArgumentsReadback(row),
				wakeOnce: row.wakeOnce,
				wakeConversationId: row.wakeConversationId,
				status: row.status,
				lastDispatchAt: row.lastDispatchAt,
			})),
		};
	});

export const createEventTriggerProcedure = authedTedisOs.createEventTrigger
	.use(withAuthorization("integrations:manage", "tedis:write"))
	.handler(async ({ input, context }) => {
		if (context.tediId && context.tediId !== input.tediId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"A tedi can only install its own event trigger",
			);
		const tedi = await requireTediAccess(context, input.tediId);
		const target = {
			tediId: tedi.id,
			skillId: input.skillId,
			skillRevision: input.skillRevision,
			connectionScope: "tenant" as const,
		};
		switch (input.event) {
			case "pull_request_opened":
				return registerSubscription(context, tedi.organizationId, {
					...target,
					connectionInstanceId: input.connectionInstanceId,
					adapter: "github_webhook",
					providerId: input.providerId,
					resourceKey: input.repository.toLowerCase(),
					deliveryMode: "push",
					githubWebhook: {
						events: ["pull_request"],
						pullRequestOpenedOnly: true,
						maxWakesPerHour: 12,
					},
				});
			case "new_email":
				return registerSubscription(context, tedi.organizationId, {
					...target,
					connectionInstanceId: input.connectionInstanceId,
					adapter: "gmail_inbox",
					providerId: "google-gmail",
					resourceKey: "INBOX",
					deliveryMode: "poll",
				});
			case "new_channel_message":
				return registerSubscription(context, tedi.organizationId, {
					...target,
					connectionInstanceId: input.connectionInstanceId,
					adapter: "slack_channel",
					providerId: "slack",
					resourceKey: input.channelId,
					deliveryMode: "poll",
				});
			case "mcp_event": {
				const source = await resolveMcpEventSource(
					context.db,
					tedi.organizationId,
					input,
				);
				const wakeConversationId =
					input.skillId === undefined
						? await wokenConversation(context, tedi, input.conversationId)
						: undefined;
				try {
					return await registerSubscription(context, tedi.organizationId, {
						...target,
						connectionInstanceId: source.connectionInstanceId,
						...(wakeConversationId
							? {
									skillId: undefined,
									skillRevision: undefined,
									wakeConversationId,
								}
							: {}),
						wakeOnce: input.once,
						followUntil: input.followUntil,
						adapter: "mcp_events",
						providerId: input.providerId,
						deliveryMode: input.deliveryMode,
						mcpEvents: {
							appId: source.appId,
							eventName: input.eventName,
							arguments: input.arguments,
							maxWakesPerHour: input.maxWakesPerHour,
						},
					});
				} catch (error) {
					// The upstream's own answer (an unknown event, a missing delivery
					// mode or argument) tells the caller how to fix the request.
					if (error instanceof Error && error.message.startsWith("Upstream "))
						throw createError(ErrorCodes.BAD_REQUEST, error.message);
					throw error;
				}
			}
		}
	});

/** The chat an event wakes: the one named, or the one the tedi answers in. */
async function wokenConversation(
	context: Parameters<typeof requireTediAccess>[0],
	tedi: { id: string; organizationId: string },
	named: string | undefined,
) {
	if (named && !chatWorkspaceId(named)) return named;
	const own = await delegatingConversation(context, tedi);
	// A workspace chat belongs to its person; a tedi may only name its own.
	if (named && named !== own)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"An event can only wake the workspace chat this run was started from",
		);
	return own;
}

/**
 * The conversation a delegated tedi is answering in. The MCP edge sets
 * the Home run from the tedi's own token, and only on a service-binding call.
 */
async function delegatingConversation(
	context: Parameters<typeof requireTediAccess>[0],
	tedi: { id: string; organizationId: string },
) {
	const homeRunId = context.headers.get("X-Tedix-Home-Run-Id");
	const run =
		homeRunId &&
		context.authType === "service-binding" &&
		context.tediId === tedi.id
			? await getKernelRuntimeRun(context.db, {
					id: homeRunId,
					organizationId: tedi.organizationId,
				})
			: undefined;
	if (
		!run ||
		!(
			run.conversationId.startsWith("home:") ||
			chatWorkspaceId(run.conversationId)
		)
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Name the conversationId to wake: this call does not come from a delegated conversation",
		);
	return run.conversationId;
}

/** Fill in the app and account a tedi left out when only one of each fits. */
async function resolveMcpEventSource(
	db: Parameters<typeof listConnectionInstances>[0] &
		Parameters<typeof listAppsReferencingConnectionProvider>[0] &
		Parameters<typeof getAppByIdForOrganization>[0],
	organizationId: string,
	input: {
		providerId: string;
		appId?: string;
		connectionInstanceId?: string;
	},
) {
	const pick = (kind: string, ids: string[], labels: string[]) => {
		if (ids.length === 1) return ids[0]!;
		throw createError(
			ErrorCodes.BAD_REQUEST,
			ids.length
				? `Several ${kind}s use ${input.providerId}; pass one: ${labels.join(", ")}`
				: `No ${kind} uses ${input.providerId} in this organization`,
		);
	};
	const [apps, accounts] = await Promise.all([
		listAppsReferencingConnectionProvider(db, input.providerId, {
			organizationId,
		}).then(async (rows) => {
			const apps = await Promise.all(
				rows
					.filter((row) => row.connectionProviderId === input.providerId)
					.map((row) => getAppByIdForOrganization(db, row.id, organizationId)),
			);
			// An app still waiting for its tenant endpoint cannot list events.
			return apps.flatMap((app) => {
				if (!app) return [];
				const config = readAppMcpConfig(app);
				return config.tenantMcpEndpointRequired && !config.tenantMcpBinding
					? []
					: [app];
			});
		}),
		input.connectionInstanceId
			? []
			: listConnectionInstances(db, { organizationId }).then((rows) =>
					rows.filter((row) => row.providerId === input.providerId),
				),
	]);
	const appLabels = apps.map((app) => `appId ${app.id} (${app.slug})`);
	// A named app that cannot list events would fail inside registration.
	if (input.appId && !apps.some((app) => app.id === input.appId))
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`App ${input.appId} cannot send ${input.providerId} events in this organization. ${appLabels.length ? `Leave out appId or use ${appLabels.join(", ")}` : `No app here can send ${input.providerId} events`}`,
		);
	return {
		appId:
			input.appId ??
			pick(
				"app",
				apps.map((app) => app.id),
				appLabels,
			),
		connectionInstanceId:
			input.connectionInstanceId ??
			pick(
				"account",
				accounts.map((account) => account.id),
				accounts.map((account) => `connectionInstanceId ${account.id}`),
			),
	};
}
