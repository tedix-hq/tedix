import { implement } from "@orpc/server";
import { productionReportsContract } from "@tedix/api-contract/contracts/production-reports";
import {
	PRODUCTION_REPORT_IDS,
	PRODUCTION_REPORT_ROW_LIMIT,
} from "@tedix/api-contract/schemas/production-reports";
import { addWorkItemComment } from "@tedix/db/queries/work-items/comments";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import { toJsonRecord } from "@tedix/db/utils/json";
import {
	productionReportReceipt,
	productionReportUnavailableReason,
	runProductionReport,
} from "../../services/production-reports";
import { PRODUCTION_REPORTS } from "../../services/production-reports-catalog";
import { ProductionReportCursorError } from "../../services/production-reports-types";
import {
	listProductionWorkers,
	productionLogsUnavailableReason,
	queryProductionLogs,
} from "../../services/production-logs";
import { productionWriteRefusal } from "../../services/production-reports-write-grants";
import { withAuth } from "../orpc-forwarded-identity";
import { withAuthorization } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withOrg } from "../org-scope";
import { verifiedExternalAgent } from "./work-items-external-agent-session";
import { stampExternalAgentMetadata } from "./work-items-principal";

const authed = implement(productionReportsContract)
	.$context<BaseContext>()
	.use(withAuth);

const RUNNER_ONLY =
	"Only a runner's verified external agent session may run a report, and only for the Work of its own active admitted Attempt";

/** Run one Cloudflare read for the operator organization, or refuse it. */
async function readCloudflare<T>(
	kind: "logs" | "workers",
	context: BaseContext,
	organizationId: string,
	read: () => Promise<T>,
): Promise<T> {
	const unavailable = productionLogsUnavailableReason(
		kind,
		context.env,
		organizationId,
	);
	if (unavailable) throw createError(ErrorCodes.FORBIDDEN, unavailable);
	try {
		return await read();
	} catch (error) {
		console.warn(
			JSON.stringify({
				signal: "production_logs.failed",
				kind,
				organizationId,
				message: error instanceof Error ? error.message : String(error),
			}),
		);
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Cloudflare could not be read; this says nothing about whether events exist",
		);
	}
}

/** The verified runner and its active admitted Attempt on the named Work Item. */
async function requireAdmittedRunner(
	context: BaseContext,
	organizationId: string,
	input: { workItemId: string; attemptId: string },
) {
	const forbidden = createError(
		ErrorCodes.FORBIDDEN,
		"Production reports require the caller's active admitted Attempt on that Work Item",
	);
	const agent = await verifiedExternalAgent(context, organizationId);
	if (!agent) throw forbidden;
	try {
		const attempt = await getAuthoritativeWorkItemAttempt(context.db, {
			orgId: organizationId,
			workItemId: input.workItemId,
			attemptId: input.attemptId,
			executor: agent.executor,
			sessionId: agent.executor.sessionId,
			externalSessionKey: agent.externalSessionKey,
		});
		if (!attempt.admissionId) throw forbidden;
	} catch (error) {
		if (error instanceof WorkFactoryError && error.code === "STALE_ATTEMPT")
			throw forbidden;
		throw error;
	}
	return agent;
}

export const productionReportsContractRouter = {
	queryLogs: authed.queryLogs
		.use(withAuthorization("settings:manage", "mcp:observe.read"))
		.use(withOrg)
		.handler(({ input, context }) =>
			readCloudflare("logs", context, context.organizationId, () =>
				queryProductionLogs(context.env, input),
			),
		),

	listWorkers: authed.listWorkers
		.use(withAuthorization("settings:manage", "mcp:observe.read"))
		.use(withOrg)
		.handler(({ context }) =>
			readCloudflare("workers", context, context.organizationId, () =>
				listProductionWorkers(context.env),
			),
		),

	list: authed.list
		.use(
			withAuthorization(
				{
					handlerOwnedUserAuthorization:
						"The catalog is reviewed checked-in metadata; availability is computed for the caller's own organization",
				},
				"mcp:work.read",
			),
		)
		.use(withOrg)
		.handler(async ({ context }) => ({
			reports: PRODUCTION_REPORT_IDS.map((id) => {
				const definition = PRODUCTION_REPORTS[id];
				const unavailableReason = productionReportUnavailableReason(
					id,
					context.env,
					context.organizationId,
				);
				return {
					id,
					title: definition.title,
					description: definition.description,
					scope: definition.scope,
					source: definition.source,
					rowLimit: PRODUCTION_REPORT_ROW_LIMIT,
					timeLimitMs: definition.timeLimitMs,
					pages: definition.pages,
					available: unavailableReason === null,
					unavailableReason,
				};
			}),
		})),

	run: authed.run
		.use(
			withAuthorization(
				{ handlerOwnedUserAuthorization: RUNNER_ONLY },
				"mcp:work.write",
			),
		)
		.use(withOrg)
		.handler(async ({ input, context }) => {
			const organizationId = context.organizationId;
			const agent = await requireAdmittedRunner(context, organizationId, input);
			const unavailable = productionReportUnavailableReason(
				input.reportId,
				context.env,
				organizationId,
			);
			if (unavailable) throw createError(ErrorCodes.FORBIDDEN, unavailable);
			if (PRODUCTION_REPORTS[input.reportId].writes) {
				const refused = await productionWriteRefusal({
					id: input.reportId,
					context,
					organizationId,
					executorId: agent.executor.id,
				});
				if (refused) throw createError(ErrorCodes.FORBIDDEN, refused);
			}
			if (input.cursor && !PRODUCTION_REPORTS[input.reportId].pages)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`${input.reportId} does not page; call it without a cursor`,
				);
			const started = Date.now();
			const now = new Date(started);
			let run;
			try {
				run = await runProductionReport(input.reportId, {
					context,
					organizationId,
					cursor: input.cursor,
					now,
				});
			} catch (error) {
				if (error instanceof ProductionReportCursorError)
					throw createError(ErrorCodes.BAD_REQUEST, error.message);
				console.warn(
					JSON.stringify({
						signal: "production_report.failed",
						reportId: input.reportId,
						organizationId,
						message: error instanceof Error ? error.message : String(error),
					}),
				);
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					`Production report ${input.reportId} could not be read; nothing was posted`,
				);
			}
			const ranAt = now.toISOString();
			const durationMs = Date.now() - started;
			const definition = PRODUCTION_REPORTS[input.reportId];
			const comment = await addWorkItemComment(context.db, {
				id: crypto.randomUUID(),
				workItemId: input.workItemId,
				orgId: organizationId,
				authorType: "external_agent",
				authorId: agent.executor.id,
				recordActivity: true,
				opensOwnerUpdate: false,
				body: productionReportReceipt({
					id: input.reportId,
					ranAt,
					durationMs,
					run,
					cursor: input.cursor,
				}),
				metadata: toJsonRecord(
					stampExternalAgentMetadata(agent, {
						kind: "production_report_receipt",
						reportId: input.reportId,
						attemptId: input.attemptId,
						scope: definition.scope,
						source: definition.source,
						store: run.store,
						ranAt,
						durationMs,
						rowCount: run.rows.length,
						complete: run.complete,
						nextCursor: run.nextCursor,
					}),
				),
				createdAt: new Date().toISOString(),
			});
			return {
				reportId: input.reportId,
				scope: definition.scope,
				source: definition.source,
				store: run.store,
				ranAt,
				durationMs,
				complete: run.complete,
				nextCursor: run.nextCursor,
				rows: run.rows,
				receipt: { workItemId: input.workItemId, commentId: comment.id },
			};
		}),
};
