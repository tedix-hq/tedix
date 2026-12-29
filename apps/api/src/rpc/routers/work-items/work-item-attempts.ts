import type { DbQueryClient } from "@tedix/db/query-client";
import {
	canonicalSettlementMetadata,
	createCommitResolver,
	settlementCommitShas,
} from "@tedix/db/queries/git-commit-aliases";
import { grantLaneAttempt } from "@tedix/db/queries/work-items/lane-attempt-grants";
import { grantSharedRun } from "@tedix/db/queries/work-items/shared-run-limit";
import { isOrganizationOwnerLeadAgent } from "@tedix/db/queries/work-items/approval-actors";
import { getProjectById } from "@tedix/db/queries/projects/crud";
import { getRunnerChecks } from "@tedix/db/queries/runner-policy";
import { ownerOnlyCompletionProblem } from "@tedix/db/queries/work-items/work-review-policy";
import { tediAttemptGrantRefusal } from "./attempt-grant-policy";
import {
	WorkAttemptCliRouteSchema,
	WorkAttemptCheckoutRepositorySchema,
	WorkAttemptCliRowSchema,
	ListWorkAttemptCliProjectionResultSchema,
} from "@tedix/api-contract/schemas/work-cli-projections";
import {
	listWorkItemAttemptPages,
	listWorkItemAttempts,
} from "@tedix/db/queries/work-items/attempt-reads";
import { presentedAttemptRuntimeState } from "@tedix/db/queries/work-items/attempt-pause";
import { createError, ErrorCodes } from "../../orpc";
import { withAuthorization } from "../../orpc-authorization";
import { hasScope } from "@tedix/mcp-shared/auth/scopes";
import { verifiedExternalAgent } from "../work-items-external-agent-session";
import { assertTediAccess } from "../work-items-tedi-access";
import { verifiedActiveUserMembership } from "../work-items-user-membership";
import {
	assertWorkItemAccess,
	requireOwnerAdminWorkItemAuthor,
} from "./access-guards";
import { authOs, cliLedgerOs } from "./work-authorization";
import { rethrowAttemptWriteError } from "./work-item-errors";
import { requireOrgId } from "../../org-scope";

export const grantLaneAttemptProcedure = authOs
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only an accountable Work owner, organization owner, admin, verified designated LEAD or authorized supervisor tedi can grant a retry",
			},
			"mcp:work.write",
		),
	)
	.grantLaneAttempt.handler(async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		const external = await verifiedExternalAgent(context, workItem.orgId);
		if (
			external &&
			(workItem.disposition !== "accepted" ||
				workItem.workKind !== "coding" ||
				!(await isOrganizationOwnerLeadAgent(
					context.db,
					workItem.orgId,
					external.executor.id,
				)) ||
				ownerOnlyCompletionProblem(
					workItem,
					await getRunnerChecks(context.db, workItem.orgId),
				))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the organization's designated LEAD can grant an agent retry on accepted coding Work within the owner's delegation",
			);
		if (input.attemptId === undefined) {
			// Agents spend this limit, so only a person can raise it.
			if (external || (context.tediId && context.authType !== "user"))
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only a person can allow a run past the shared run limit",
				);
			const member = await verifiedActiveUserMembership(
				context,
				workItem.orgId,
			);
			const requireAccountableOwner =
				member.role !== "owner" && member.role !== "admin";
			if (
				requireAccountableOwner &&
				(workItem.accountableOwnerType !== "user" ||
					workItem.accountableOwnerId !== member.userId)
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only the Work owner or an organization owner or admin can act on this hold",
				);
			try {
				return await grantSharedRun(context.db, {
					orgId: workItem.orgId,
					workItemId: workItem.id,
					userId: member.userId,
					expectedWorkItemVersion:
						input.expectedWorkItemVersion ?? workItem.version,
					requireAccountableOwner,
					reason: input.reason,
					now: new Date().toISOString(),
				});
			} catch (error) {
				rethrowAttemptWriteError(error);
			}
		}
		const failureLimit = input.expectedWorkItemVersion !== undefined;
		if (external && failureLimit)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only a person can act on this hold",
			);
		let requireAccountableOwner = false;
		let actor: Parameters<typeof grantLaneAttempt>[1]["actor"];
		if (external) {
			actor = external.executor;
		} else if (failureLimit && context.tediId && context.authType !== "user") {
			// A supervisor tedi acts on the hold under its own identity only when
			// a person set its tool policy to delegated Work writes, and only as
			// the accountable owner or with the Work admin scope an owner or admin
			// would hold.
			const tedi = await assertTediAccess(
				context,
				context.tediId,
				workItem.orgId,
			);
			if (tedi.toolPolicy?.delegatedWork !== "write")
				throw createError(
					ErrorCodes.FORBIDDEN,
					"This tedi's tool policy does not allow Work decisions",
				);
			if (tedi.toolPolicy.workAttemptGrant !== undefined) {
				// A person enabled the grant policy: it alone decides which Work
				// this tedi may re-arm, and it never reaches high risk Work.
				const refusal = tediAttemptGrantRefusal(
					tedi,
					workItem,
					workItem.projectId
						? await getProjectById(context.db, workItem.projectId)
						: null,
				);
				if (refusal) throw createError(ErrorCodes.FORBIDDEN, refusal);
			} else {
				requireAccountableOwner = !hasScope(
					context.tediScopes ?? [],
					"mcp:work.admin",
				);
				if (
					requireAccountableOwner &&
					(workItem.accountableOwnerType !== "tedi" ||
						workItem.accountableOwnerId !== tedi.id)
				)
					throw createError(
						ErrorCodes.FORBIDDEN,
						"Only the Work owner or a tedi with Work admin scope can act on this hold",
					);
			}
			actor = { type: "tedi", id: tedi.id };
		} else if (failureLimit) {
			const member = await verifiedActiveUserMembership(
				context,
				workItem.orgId,
			);
			requireAccountableOwner =
				member.role !== "owner" && member.role !== "admin";
			if (
				requireAccountableOwner &&
				(workItem.accountableOwnerType !== "user" ||
					workItem.accountableOwnerId !== member.userId)
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only the Work owner or an organization owner or admin can act on this hold",
				);
			actor = { type: "user", id: member.userId };
		} else {
			actor = {
				type: "user",
				id: await requireOwnerAdminWorkItemAuthor(
					context,
					workItem.orgId,
					"Granting a lane Attempt",
				),
			};
		}
		try {
			return await grantLaneAttempt(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				attemptId: input.attemptId,
				actor,
				expectedWorkItemVersion:
					input.expectedWorkItemVersion ?? workItem.version,
				requireFailureLimit: failureLimit,
				requireAccountableOwner,
				reason: input.reason,
				now: new Date().toISOString(),
			});
		} catch (error) {
			rethrowAttemptWriteError(error);
		}
	});

export const listAttemptCliProjectionProcedure =
	cliLedgerOs.listAttemptCliProjection.handler(async ({ input, context }) => {
		if ("workItemIds" in input) {
			const resolver = createCommitResolver(context.db);
			const pages = await listWorkItemAttemptPages(
				context.db,
				requireOrgId(context),
				input.workItemIds,
				input.limit,
			);
			await resolver.resolveMany(
				pages.flatMap((page) =>
					page.data.flatMap((row) => settlementCommitShas(row.metadata)),
				),
			);
			return {
				data: [],
				nextCursor: null,
				pages: await Promise.all(
					pages.map(async (page) => ({
						...page,
						data: await Promise.all(
							page.data.map(async (row) => ({
								...row,
								runtimeState: presentedAttemptRuntimeState(row.runtimeState),
								metadata: await canonicalSettlementMetadata(
									resolver,
									row.metadata,
								),
							})),
						),
						nextCursor: page.nextCursor
							? { at: page.nextCursor.startedAt, id: page.nextCursor.id }
							: null,
					})),
				),
			};
		}
		const w = await assertWorkItemAccess(context, input.id);
		return ListWorkAttemptCliProjectionResultSchema.parse(
			await readAttemptCliPage(context.db, {
				orgId: w.orgId,
				workItemId: w.id,
				cursor: input.cursor
					? { startedAt: input.cursor.at, id: input.cursor.id }
					: undefined,
				limit: input.limit,
			}),
		);
	});

/** The newest runs of one Work Item, as the CLI shows them. */
export async function readAttemptCliPage(
	db: DbQueryClient,
	options: Parameters<typeof listWorkItemAttempts>[1],
) {
	const page = await listWorkItemAttempts(db, options);
	return {
		data: page.data.map((row) =>
			WorkAttemptCliRowSchema.strip().parse({
				...row,
				runtimeState: presentedAttemptRuntimeState(row.runtimeState),
				runnerMetrics: row.metadata.runnerMetrics,
				route: WorkAttemptCliRouteSchema.safeParse(row.metadata.routing).data,
				checkoutRepository: WorkAttemptCheckoutRepositorySchema.safeParse(
					row.metadata.checkoutRepository,
				).data,
			}),
		),
		nextCursor: page.nextCursor
			? { at: page.nextCursor.startedAt, id: page.nextCursor.id }
			: null,
	};
}
