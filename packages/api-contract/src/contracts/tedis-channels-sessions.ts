import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	ChannelTokenSchema,
	ChannelTokenValidationSchema,
	refineChannelToken,
	TediChannelConfigSchema,
	TediChannelConfigUpdateResponseSchema,
	TediIdParamSchema,
} from "../schemas/tedi";
import {
	TediSendMessageResponseSchema,
	TediSessionDeleteResponseSchema,
	TediSessionKeySchema,
	TediSessionStateListSchema,
	TediSessionStatePatchSchema,
	TediSessionStateSchema,
	TediSessionsBulkDeleteResponseSchema,
} from "@tedix/api-contract/schemas/tedi-sessions";

export function createTedisChannelsSessionsProcedures() {
	return {
		testChannelToken: oc
			.route({
				method: "POST",
				path: "/{tediId}/channels/test",
				summary: "Test a channel bot token without saving it",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.write" },
			})
			.input(
				TediIdParamSchema.extend({
					channel: z.enum(["telegram", "signal", "voice"]),
					token: ChannelTokenSchema,
				}).superRefine(refineChannelToken),
			)
			.output(ChannelTokenValidationSchema),

		validateChannelToken: oc
			.route({
				method: "POST",
				path: "/channels/test",
				summary: "Validate a channel bot token before creating a tedi",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.write" },
			})
			.input(
				z
					.object({
						channel: z.enum(["telegram", "signal", "voice"]),
						token: ChannelTokenSchema,
					})
					.superRefine(refineChannelToken),
			)
			.output(ChannelTokenValidationSchema),

		// =====================================================================
		// CHANNEL CONFIGURATION
		// =====================================================================

		updateChannelConfig: oc
			.route({
				method: "PATCH",
				path: "/{tediId}/channels/{channel}/config",
				summary:
					"Update channel-specific configuration (groups, policies, etc.)",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.write" },
			})
			.input(
				TediIdParamSchema.extend({
					channel: z.enum(["telegram", "signal", "voice"]),
					config: TediChannelConfigSchema,
				}),
			)
			.output(TediChannelConfigUpdateResponseSchema),

		listSessionStates: oc
			.route({
				method: "GET",
				path: "/{tediId}/sessions/state",
				summary: "List session organization state",
				mcp: { tool: "list_tedi_session_states", scope: "mcp:tedis.read" },
			})
			.input(z.strictObject(TediIdParamSchema.shape))
			.output(TediSessionStateListSchema),

		updateSessionState: oc
			.route({
				method: "PATCH",
				path: "/{tediId}/sessions/{sessionKey}/state",
				summary: "Update session organization state",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.write" },
			})
			.input(
				TediIdParamSchema.extend({
					sessionKey: TediSessionKeySchema,
				}).extend(TediSessionStatePatchSchema.shape),
			)
			.output(TediSessionStateSchema),

		deleteSession: oc
			.route({
				method: "DELETE",
				path: "/{tediId}/sessions/{sessionKey}",
				summary: "Delete a tedi session",
				mcp: { scope: "mcp:tedis.admin" },
			})
			.input(
				TediIdParamSchema.extend({
					sessionKey: TediSessionKeySchema,
				}),
			)
			.output(TediSessionDeleteResponseSchema),

		deleteSessions: oc
			.route({
				method: "POST",
				path: "/{tediId}/sessions/bulk-delete",
				summary:
					"Bulk-delete tedi sessions by explicit list or id-pattern / age filter (soft-delete; never touches agent:main:main)",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.admin" },
			})
			.input(
				TediIdParamSchema.extend({
					// Explicit target session keys. Takes precedence over the filter.
					sessionKeys: z.array(TediSessionKeySchema).max(500).optional(),
					// Case-insensitive literal substrings separated by "|", matched
					// against each conversation id (used when sessionKeys is omitted).
					// e.g. "codex|claude|smoke". Not a regular expression.
					idPattern: z.string().min(1).max(200).optional(),
					// Only match conversations whose last activity is older than N days.
					olderThanDays: z.number().int().positive().max(3650).optional(),
					// Preview the matched set without deleting.
					dryRun: z.boolean().optional(),
				}),
			)
			.output(TediSessionsBulkDeleteResponseSchema),

		// =====================================================================
		// MESSAGING
		// =====================================================================

		sendMessage: oc
			.route({
				method: "POST",
				path: "/{tediId}/message",
				summary: "Send a message to the tedi agent",
				mcp: { scope: "mcp:tedis.write" },
			})
			.input(
				TediIdParamSchema.extend({
					message: z.string().min(1).max(20000),
					session: TediSessionKeySchema.optional(),
					channel: z.string().min(1).max(64).optional(),
					wait: z.boolean().optional(),
				}),
			)
			.output(TediSendMessageResponseSchema),
	};
}
