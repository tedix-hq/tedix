import {
	CreateTediEventTriggerSchema,
	ProviderEventStatusSchema,
} from "../schemas/provider-events";
import "@orpc/openapi/extensions/route";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	TediCronSyncResponseSchema,
	TediIdParamSchema,
	TediRuntimeStatusSchema,
	TediScheduleListResponseSchema,
	TediRuntimeOutboxDiagnosticResponseSchema,
	TediLegacyCensusInputSchema,
	TediLegacyCensusResponseSchema,
	TediRuntimeRecoveryQuerySchema,
	TediRuntimeRecoveryDiagnosticResponseSchema,
	TelegramSecretPilotPhaseSchema,
	TelegramSecretPilotReceiptSchema,
	PrivateDelegationCheckReceiptSchema,
	TediWakeResponseSchema,
} from "../schemas/tedi";

export function createTedisRuntimeInspectionProcedures() {
	return {
		getStatus: oc
			.route({
				tags: ["REST"],
				method: "GET",
				path: "/{tediId}/status",
				summary: "Get tedi runtime status",
				description:
					"Read the current runtime status of an organization-owned tedi.",
			})
			.input(TediIdParamSchema)
			.output(TediRuntimeStatusSchema),

		listSchedules: oc
			.route({
				method: "GET",
				path: "/{tediId}/schedules",
				summary: "List a tedi's schedules and event triggers",
				description:
					"Read recurring schedules and provider event triggers for a tedi. Skill schedules and event triggers remain visible when the tedi runtime is unreachable.",
			})
			.input(TediIdParamSchema)
			.output(TediScheduleListResponseSchema),

		createEventTrigger: oc
			.route({
				method: "POST",
				path: "/{tediId}/event-triggers",
				summary:
					"Subscribe to an event: run a tedi workflow, or wake the tedi to report back in a conversation, when a pull request, email, Slack message or MCP event (such as a run finishing) arrives",
				description:
					"Use the exact connected organization account and an active workflow skill owned by the tedi. Choose pull_request_opened for a GitHub repository, new_email for Gmail Inbox, new_channel_message for a Slack channel ID, or mcp_event for an event an organization MCP app lists in events/list (for example a coding host's run-finished event with arguments { threadIds: [<thread id>] }). An mcp_event trigger must name the threads, runs or other resources it follows. appId and connectionInstanceId may be omitted when the organization has one app and one account for providerId. Without a skill the event wakes the tedi in a conversation so it can report back: the conversation it was delegated from unless conversationId names another. To follow a run, select its scoped event stream and pass followUntil with the exact field and string value that identify the terminal event in its data. It wakes for each event within its wake budget and turns off after the terminal event or one hour. once: true switches the trigger off after the first event; if no event arrives within an hour, the tedi is woken once to check the resource itself. An event that happened before the trigger existed is not delivered, so right after creating it, read the resource once; if it already finished, report the result now. The trigger is ready when the returned status is active. Check list_tedi_schedules before creating a trigger that may already exist.",
			})
			.input(CreateTediEventTriggerSchema)
			.output(ProviderEventStatusSchema),

		inspectRuntimeRecovery: oc
			.route({
				method: "GET",
				path: "/{tediId}/runtime-recovery/inspect",
				summary: "Inspect an existing Pi session's native recovery state",
				description:
					"Platform-admin-only metadata for an exact existing session and optional operation. Does not submit, resume, configure, or create a conversation.",
				tags: ["internal"],
			})
			.input(TediIdParamSchema.extend(TediRuntimeRecoveryQuerySchema.shape))
			.output(TediRuntimeRecoveryDiagnosticResponseSchema),

		runTelegramSecretPilot: oc
			.route({
				method: "POST",
				path: "/{tediId}/telegram-secret-pilot",
				summary: "Run one step of the owner-local Telegram token pilot",
				description:
					"Platform-admin-only, for the one tedi the operator designated. Moves its Telegram bot token between the shared secret store and the tedi's own store, or checks it there. Returns counters and denial codes, never the token or its ciphertext.",
				tags: ["internal"],
			})
			.input(
				TediIdParamSchema.extend({ phase: TelegramSecretPilotPhaseSchema }),
			)
			.output(TelegramSecretPilotReceiptSchema),

		checkPrivateDelegationStore: oc
			.route({
				method: "POST",
				path: "/{tediId}/private-delegation-check",
				summary:
					"Check the tedi's private delegation store against an owner grant",
				description:
					"Runs a fixture owner grant through the deployed private delegation store in the tedi's runtime: it must be accepted while granted and rejected after removal or a new revision. Writes no grant and changes no owner setting; returns the deployed commit and each verdict.",
				tags: ["internal"],
			})
			.input(TediIdParamSchema)
			.output(PrivateDelegationCheckReceiptSchema),

		inspectRuntimeOutbox: oc
			.route({
				method: "GET",
				path: "/{tediId}/runtime-outbox/inspect",
				summary: "Inspect one tedi run's ledger delivery queue",
				description:
					"Platform-admin-only, payload-free diagnostic for one exact Agent-runtime run. Does not redrive or mutate the queue.",
				tags: ["internal"],
			})
			.input(
				TediIdParamSchema.extend({
					runId: z
						.string()
						.min(1)
						.max(512)
						.refine((value) => value === value.trim()),
				}),
			)
			.output(TediRuntimeOutboxDiagnosticResponseSchema),

		inspectRuntimeLegacyCensus: oc
			.route({
				method: "POST",
				path: "/runtime-legacy-census",
				summary: "Count tedi runtime objects that still hold legacy state",
				description:
					"Platform-admin-only, read-only census of one page of AgentTediDO object ids. Reads each object's storage without starting it and returns aggregate counts per legacy predicate, their union, and inspected and unreadable totals. Never returns ids or payloads.",
				tags: ["internal"],
			})
			.input(TediLegacyCensusInputSchema)
			.output(TediLegacyCensusResponseSchema),

		inspectAgentMemory: oc
			.route({
				method: "GET",
				path: "/{tediId}/agent-memory/inspect",
				summary: "Inspect a governed Agent Memory projection",
				description:
					"Platform-admin validation surface for bounded session inspection and optional low-effort recall.",
				tags: ["internal"],
			})
			.input(
				TediIdParamSchema.extend({
					sessionId: z.string().trim().min(1).max(64),
					query: z
						.string()
						.trim()
						.min(1)
						.max(1_000)
						.optional()
						.describe(
							"Optional bounded recall query; absence performs session inspection only.",
						),
				}),
			)
			.output(
				z.object({
					ok: z.literal(true),
					sessionId: z.string(),
					memories: z.array(z.record(z.string(), z.unknown())),
					recall: z
						.record(z.string(), z.unknown())
						.optional()
						.describe("Present only when the request includes a recall query."),
				}),
			),

		wake: oc
			.route({
				method: "POST",
				path: "/{tediId}/wake",
				summary: "Wake a tedi runtime and optionally wait until ready",
			})
			.input(
				TediIdParamSchema.extend({
					reason: z.string().optional(),
				}),
			)
			.output(TediWakeResponseSchema),

		triggerCronSync: oc
			.route({
				method: "POST",
				path: "/{tediId}/cron-sync",
				tags: ["internal"],
				summary: "Reconcile policy cron schedules on demand",
				description:
					"Reconciles current D1 policy-pack cron templates into the tedi's durable Agent-runtime scheduler. Returns cronBootstrap diagnostics. Pass forceUpdate=true to re-register matching template schedules as well as applying normal drift repairs.",
			})
			.input(
				TediIdParamSchema.extend({
					forceUpdate: z
						.boolean()
						.optional()
						.describe(
							"When true, re-registers matching policy-template schedules as well as applying normal drift repairs",
						),
				}),
			)
			.output(TediCronSyncResponseSchema),
	};
}
