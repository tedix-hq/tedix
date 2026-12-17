import { AUTHZ } from "../../orpc-authorization";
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
	shouldFailSoftHomeRunSetRead,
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
import { authed } from "./policy-normalization";
import { readOrgGovernancePolicy } from "./governance-policy";
import { resolveApprovalTtlHours } from "@tedix/api-contract/utils/kernel-write-approval";
import { homeDelegationApprovalExpiresAt } from "../../../kernel/progress-ledger";
import { emptyKernelRunSet } from "./kernel-conversation-index";
import { withDelegationResolutionRecovery } from "./delegation-resolution-recovery";
import { summarizeRunSetReconciliation } from "./reconciliation-observability";

export const readRunSetRoute = authed.readRunSet
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		await ensureHomeConversationAccess(context, {
			conversationId: input.conversationId,
			organizationId,
			required: "read",
		});
		const limit = input.limit ?? 50;
		// Zero-based offset into the newest-first run rows. Default 0 keeps the
		// no-offset caller's behavior identical (head page). The Home cockpit
		// pages with offset>0 to backfill a heavy conversation's tail without
		// inflating the SSR first page.
		const offset = input.offset ?? 0;
		let rows: KernelRuntimeRun[];
		try {
			rows = await listKernelRuntimeRuns(context.db, {
				organizationId,
				conversationId: input.conversationId,
				limit,
				offset,
			});
		} catch (error) {
			if (shouldFailSoftHomeRunSetRead(error)) {
				console.warn("[kernelRuntime] run-set read failed", {
					organizationId,
					conversationId: input.conversationId,
					error: errorMessage(error),
				});
				return {
					runSet: emptyKernelRunSet({
						conversationId: input.conversationId,
						organizationId,
					}),
				};
			}
			throw error;
		}
		const [{ childRunStatuses, unavailableChildRunKeys }, approvalMirrorRows] =
			await Promise.all([
				readChildRunStatusesForRunRows(context, rows),
				listActiveKernelApprovalMirrors(context.db, {
					organizationId,
					parentConversationId: input.conversationId,
					limit: 100,
				}).catch((error) => {
					// Rebuildable rendering projection: never let its absence or a
					// transient read failure take down the canonical Home run-set.
					console.warn("[kernelRuntime] approval-mirror read failed", {
						organizationId,
						conversationId: input.conversationId,
						error: errorMessage(error),
					});
					return undefined;
				}),
			]);
		const reconciledRows = await withDelegationResolutionRecovery(
			context,
			await reconcileHomeRunRowsFromChildStatus(context, {
				unavailableChildRunKeys,
				childRunStatuses,
				rows,
			}),
		);
		const reconciliation = summarizeRunSetReconciliation(rows, reconciledRows);
		if (reconciliation) {
			console.info("[kernelRuntime] run-set reconciliation applied", {
				organizationId,
				conversationId: input.conversationId,
				...reconciliation,
			});
		}
		const fullRuns = await withDelegatedRunSettledCharges(
			context,
			organizationId,
			reconciledRows.map((row) =>
				normalizeHomeRunRecord(row, childRunStatuses),
			),
		);
		// Summary mode: shed the per-run `metadata` bags and
		// the approval-mirror rendering projection — both optional in the schema
		// and both bulk a scanning agent never needed. Identity, status, timing,
		// progress, and usage survive untouched.
		const runs = input.summary
			? fullRuns.map(({ metadata: _metadata, ...run }) => run)
			: fullRuns;
		return {
			runSet: {
				activeRunIds: runs
					.filter((run) => isActiveHomeRunStatus(run.status))
					.map((run) => run.id),
				conversationId: input.conversationId,
				organizationId,
				runs,
				...(approvalMirrorRows && !input.summary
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
	let byRun: Awaited<ReturnType<typeof sumRunCreditsByRun>>;
	try {
		byRun = await sumRunCreditsByRun(context.db, {
			organizationId,
			runIds: childRunIds,
		});
	} catch (error) {
		console.warn("[kernelRuntime] delegated run charge read failed", {
			organizationId,
			error: errorMessage(error),
		});
		return runs;
	}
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
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		await ensureHomeConversationAccess(context, {
			conversationId: input.conversationId,
			organizationId,
			required: "read",
		});
		const runIds: string[] = [];
		let runCount = 0;
		for (let page = 0; page < CONVERSATION_CHARGE_RUN_PAGES; page++) {
			const rows = await listKernelRuntimeRuns(context.db, {
				organizationId,
				conversationId: input.conversationId,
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
