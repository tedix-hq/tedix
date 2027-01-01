import {
	findAskedConversation,
	runAskedChat,
} from "../../../services/asked-chat";
import { AUTHZ, withAuthorization } from "../../orpc-authorization";
import { type BaseContext } from "../../orpc";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import { type KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import {
	listKernelRuntimeRuns,
	listPendingDelegationRuns,
} from "@tedix/db/queries/kernel-run-reads";
import {
	errorMessage,
	isActiveHomeRunStatus,
	resolveOrganizationId,
} from "../kernel/runtime-shared";
import { ensureHomeConversationAccess } from "../kernel/kernel-event-rows";
import { reconcileHomeRunRowsFromChildStatus } from "../kernel/run-store-reconciliation";
import { normalizeHomeRunRecord } from "../kernel/run-store-normalization";
import {
	sumRunCredits,
	sumRunCreditsByRun,
} from "@tedix/db/queries/billing/spending";
import { listActiveKernelApprovalMirrors } from "@tedix/db/queries/kernel-approval-mirrors";
import { readChildRunStatusesForRunRows } from "../kernel/home-plan";
import { authed } from "./procedures";
import { readOrgGovernancePolicy } from "./governance-policy";
import { resolveApprovalTtlHours } from "@tedix/api-contract/utils/kernel-write-approval";
import { withTimeout } from "@tedix/worker-kit/with-timeout";
import { homeDelegationApprovalExpiresAt } from "../../../kernel/progress-ledger";
import { emptyKernelRunSet } from "./kernel-conversation-filters";
import { withDelegationResolutionRecovery } from "./delegation-resolution-recovery";
import { summarizeRunSetReconciliation } from "./reconciliation-observability";

const RUN_PAGE_BUDGET_MS = 3_000;
const RUN_STATE_BUDGET_MS = 4_000;
const RUN_CHARGES_BUDGET_MS = 2_000;

export const readRunSetRoute = authed.readRunSet
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		const conversationId = await findAskedConversation(context, {
			organizationId,
			conversationId: input.conversationId,
		});
		await ensureHomeConversationAccess(context, {
			conversationId,
			organizationId,
			required: "read",
		});
		const readPart = <T>(part: string, pending: Promise<T>, budgetMs: number) =>
			withTimeout(pending, budgetMs, part).catch((error) => {
				console.warn("[kernelRuntime] run-set read failed", {
					part,
					organizationId,
					conversationId,
					error: errorMessage(error),
				});
				return undefined;
			});
		const rows = await readPart(
			"run page",
			listKernelRuntimeRuns(context.db, {
				organizationId,
				conversationId,
				limit: input.limit ?? 50,
				offset: input.offset ?? 0,
			}),
			RUN_PAGE_BUDGET_MS,
		);
		if (!rows) {
			return {
				runSet: {
					...emptyKernelRunSet({
						conversationId,
						organizationId,
					}),
					readStatus: "unavailable" as const,
				},
			};
		}
		const [state, approvalMirrorRows] = await Promise.all([
			readPart(
				"run state",
				readReconciledRunSet(context, rows),
				RUN_STATE_BUDGET_MS,
			),
			input.summary
				? undefined
				: readPart(
						"approval mirrors",
						listActiveKernelApprovalMirrors(context.db, {
							organizationId,
							parentConversationId: conversationId,
							limit: 100,
						}),
						RUN_STATE_BUDGET_MS,
					),
		]);
		const reconciledRows = state?.rows ?? rows;
		const reconciliation = summarizeRunSetReconciliation(rows, reconciledRows);
		if (reconciliation) {
			console.info("[kernelRuntime] run-set reconciliation applied", {
				organizationId,
				conversationId,
				...reconciliation,
			});
		}
		const persistedRuns = reconciledRows.map((row) =>
			normalizeHomeRunRecord(row, state?.childRunStatuses),
		);
		const fullRuns =
			input.includeSettledCharges === false
				? persistedRuns
				: await readPart(
						"delegated run charges",
						withDelegatedRunSettledCharges(
							context,
							organizationId,
							persistedRuns,
						),
						RUN_CHARGES_BUDGET_MS,
					);
		const partial =
			!state ||
			state.unavailableChildRunKeys.size > 0 ||
			(!input.summary && !approvalMirrorRows) ||
			!fullRuns;
		// Summary mode: shed the per-run `metadata` bags and
		// the approval-mirror rendering projection — both optional in the schema
		// and both bulk a scanning agent never needed. Identity, status, timing,
		// progress, and usage survive untouched.
		const hydratedRuns = fullRuns ?? persistedRuns;
		const runs = input.summary
			? hydratedRuns.map(({ metadata: _metadata, ...run }) => run)
			: hydratedRuns;
		return {
			runSet: {
				activeRunIds: runs
					.filter((run) => isActiveHomeRunStatus(run.status))
					.map((run) => run.id),
				conversationId,
				organizationId,
				runs,
				...(partial ? { readStatus: "partial" as const } : {}),
				...(approvalMirrorRows
					? {
							approvalMirrors: Object.fromEntries(
								approvalMirrorRows.map((mirror) => [mirror.id, mirror]),
							),
						}
					: {}),
				updatedAt: runs[0]?.updatedAt ?? null,
				metadata: {
					source: "kernelRuntime.readRunSet",
					model: "kernel_runtime_runs",
				},
			},
		};
	});

async function readReconciledRunSet(
	context: BaseContext,
	rows: KernelRuntimeRun[],
) {
	const childState = await readChildRunStatusesForRunRows(context, rows);
	return {
		...childState,
		rows: await withDelegationResolutionRecovery(
			context,
			await reconcileHomeRunRowsFromChildStatus(context, {
				...childState,
				rows,
			}),
		),
	};
}

/**
 * Attach each delegated run's own Tedix credits. Delegated work reserves
 * credits under the child run, so that id is the charge key. Fail-soft: a
 * charge read failure leaves `settledCharge` absent instead of failing the set.
 */
async function withDelegatedRunSettledCharges(
	context: BaseContext,
	organizationId: string,
	runs: HomeRun[],
): Promise<HomeRun[]> {
	const childRunIds = runs.flatMap((run) =>
		run.childRunId ? [run.childRunId] : [],
	);
	if (!childRunIds.length) return runs;
	const byRun = await sumRunCreditsByRun(
		context.db,
		{
			organizationId,
			runIds: childRunIds,
		},
		RUN_CHARGES_BUDGET_MS,
	);
	return runs.map((run) => {
		const charge = run.childRunId ? byRun.get(run.childRunId) : undefined;
		return charge && charge.chargeCount > 0
			? { ...run, settledCharge: charge }
			: run;
	});
}

/** Bounds the run scan for one conversation's charge total. */
const CONVERSATION_CHARGE_RUN_PAGE = 100;
const CONVERSATION_CHARGE_RUN_PAGES = 20;

export const readConversationChargesRoute = authed.readConversationCharges
	.use(withAuthorization(["tedis:read", "billing:read"], "billing:read"))
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		const conversationId = await findAskedConversation(context, {
			organizationId,
			conversationId: input.conversationId,
		});
		await ensureHomeConversationAccess(context, {
			conversationId,
			organizationId,
			required: "read",
		});
		const runIds: string[] = [];
		let runCount = 0;
		for (let page = 0; page < CONVERSATION_CHARGE_RUN_PAGES; page++) {
			const rows = await listKernelRuntimeRuns(context.db, {
				organizationId,
				conversationId,
				orderBy: "created",
				limit: CONVERSATION_CHARGE_RUN_PAGE,
				offset: page * CONVERSATION_CHARGE_RUN_PAGE,
			});
			runCount += rows.length;
			for (const row of rows) {
				runIds.push(row.id);
				// Delegated work reserves credits under the child run.
				if (row.childRunId) runIds.push(row.childRunId);
			}
			if (rows.length < CONVERSATION_CHARGE_RUN_PAGE) break;
		}
		const credits = await sumRunCredits(context.db, {
			organizationId,
			runIds,
		});
		return { runCount, ...credits };
	});

/** Show every held delegation's review window, stamped or derived from the org TTL. */
function withHomeDelegationExpiry<
	T extends { createdAt: string | null; metadata: unknown },
>(run: T, approvalTtlHours: number | undefined): T {
	const metadata = run.metadata as Record<string, unknown> | null;
	const delegation = metadata?.homeDelegation as
		| Record<string, unknown>
		| null
		| undefined;
	if (!metadata || !delegation || typeof delegation.expiresAt === "string")
		return run;
	const expiresAt = homeDelegationApprovalExpiresAt(
		{ createdAt: run.createdAt, metadata },
		approvalTtlHours,
	);
	return expiresAt
		? {
				...run,
				metadata: {
					...metadata,
					homeDelegation: { ...delegation, expiresAt },
				},
			}
		: run;
}

export const listPendingHomeDelegationsRoute = authed.listPendingHomeDelegations
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		if (context.userRole !== "owner" && context.userRole !== "admin") {
			return {
				runSet: emptyKernelRunSet({
					conversationId: "__pending-home-delegations__",
					organizationId,
				}),
			};
		}
		const candidates = await listPendingDelegationRuns(context.db, {
			organizationId,
			limit: input.limit ?? 50,
			kind: "home_delegation",
			workspaceId: input.workspaceId,
		});
		const approvalTtlHours =
			candidates.length > 0
				? resolveApprovalTtlHours(
						await readOrgGovernancePolicy(context, organizationId),
					)
				: undefined;
		const visible = [];
		for (const candidate of await withDelegationResolutionRecovery(
			context,
			candidates,
		)) {
			try {
				// An owner or admin decides a run asked in a person's private chat.
				if (!runAskedChat(candidate.metadata))
					await ensureHomeConversationAccess(context, {
						conversationId: candidate.conversationId,
						organizationId,
						required: "read",
					});
				visible.push(
					normalizeHomeRunRecord(
						withHomeDelegationExpiry(candidate, approvalTtlHours),
					),
				);
			} catch {
				// A global inbox must fail closed for private conversations.
			}
		}
		return {
			runSet: {
				...emptyKernelRunSet({
					conversationId: "__pending-home-delegations__",
					organizationId,
				}),
				runs: visible,
				updatedAt: visible[0]?.updatedAt ?? null,
			},
		};
	});
