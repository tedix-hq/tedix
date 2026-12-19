/**
 * Repeatable live check of the tedi's private delegation store
 * (apps/tedi-runtime, `delegation-state-store-do.ts`) for owner grants.
 *
 * The store has no production caller yet, so this is the only way to see the
 * deployed code accept an owner grant and reject it once revoked. A fixture
 * owner setting stands in for a real one: it is never written, and its
 * projection comes from the same mapping the dispatch read uses.
 */

import {
	type PrivateDelegationCheckReceipt,
	PrivateDelegationCheckRuntimeReceiptSchema,
	type PrivateDelegationCheckRuntimeRequestSchema,
} from "@tedix/api-contract/schemas/tedi-runtime-diagnostics";
import { ownerGrantProjection } from "@tedix/db/queries/earned-delegation/entrustment-projections";
import { getOwnerGrantableActivity } from "@tedix/db/queries/earned-delegation/owner-permissions";
import type * as z from "zod";
import {
	AUTHZ,
	authedTedisOs,
	createError,
	ErrorCodes,
	requireTediAccess,
} from "./helpers";
import { agentAdminFetch } from "./runtime-admin";

export const checkPrivateDelegationStoreProcedure =
	authedTedisOs.checkPrivateDelegationStore
		.use(AUTHZ.tedisAppsWrite)
		.handler(
			async ({ input, context }): Promise<PrivateDelegationCheckReceipt> => {
				const tedi = await requireTediAccess(context, input.tediId);
				const activity = await getOwnerGrantableActivity(
					context.db,
					tedi.organizationId,
				);
				if (!activity)
					throw createError(
						ErrorCodes.CONFLICT,
						"No active activity can be granted to this tedi by an owner",
					);
				const setting = {
					id: `private-delegation-check:${crypto.randomUUID()}`,
					revision: 1,
					tediId: tedi.id,
				};
				const granted = ownerGrantProjection(setting, activity);
				const regranted = ownerGrantProjection(
					{ ...setting, revision: 2 },
					activity,
				);
				if (!granted || !regranted)
					throw createError(
						ErrorCodes.INTERNAL_SERVER_ERROR,
						"The fixture activity does not yield an owner grant",
					);
				const body: z.infer<typeof PrivateDelegationCheckRuntimeRequestSchema> =
					{
						// The fields the dispatch envelope copies from the projection.
						envelope: {
							version: "earned-delegation.v1",
							grantId: granted.grantId,
							grantRevision: granted.grantRevision,
							decisionId: granted.decisionId,
							activityId: granted.activityId,
							activityVersion: granted.activityVersion,
							taskFamily: granted.taskFamily,
							riskLevel: activity.riskLevel,
							environment: "production",
							allowedToolIds: granted.activityToolIds.slice(0, 64),
							expiresAt: null,
						},
						// A removed setting leaves no projection behind. An owner grant
						// has no constraints, which the wire schema states exactly.
						projections: {
							granted: {
								...granted,
								scope: { ...granted.scope, constraints: {} },
							},
							revoked: null,
							regranted: {
								...regranted,
								scope: { ...regranted.scope, constraints: {} },
							},
						},
					};
				const result = await agentAdminFetch(
					context,
					tedi,
					"/__admin/private-delegation-check",
					{ method: "POST", body, timeoutMs: 10_000 },
				);
				if ("error" in result)
					throw createError(
						ErrorCodes.BAD_GATEWAY,
						`Private delegation check unavailable: ${result.failure}`,
					);
				const parsed = PrivateDelegationCheckRuntimeReceiptSchema.safeParse(
					result.json,
				);
				if (!result.ok || !parsed.success)
					throw createError(
						ErrorCodes.BAD_GATEWAY,
						`Private delegation check refused: runtime ${result.status}`,
					);
				const { accepted } = parsed.data;
				return {
					...parsed.data,
					passed: accepted.granted && !accepted.revoked && !accepted.regranted,
					tediId: tedi.id,
					fixtureGrantId: setting.id,
					activity: { id: activity.id, version: activity.version },
				};
			},
		);
