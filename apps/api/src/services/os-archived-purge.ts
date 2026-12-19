/**
 * Bulk permanent deletion of archived Tedix OS items, behind one approval.
 *
 * Each kind applies the rules its one-at-a-time delete applies and never
 * forces an item: anything that fails a rule is skipped and counted by reason.
 * Work is read in id-ordered pages and every database or storage call spends
 * from a fixed budget, so one call stays well inside a Worker invocation's
 * limits; when the budget or the time runs out the call stops cleanly and
 * reports how many archived items it did not reach and the id to resume
 * after. An approved call continues from there under the same approval (see
 * `owner-tool-continuations.ts`).
 */
import type {
	OsArchivedPurgeInput,
	OsArchivedPurgeKind,
	OsArchivedPurgeResult,
} from "@tedix/api-contract/schemas/os-workspaces";
import { countArchivedKernelConversationPurgeCandidates } from "@tedix/db/queries/kernel-conversations/purge";
import {
	countArchivedOsOutputPurgeCandidates,
	countArchivedOsWorkspacePurgeCandidates,
} from "@tedix/db/queries/os-workspaces/archived-purge";
import { requireOrgId } from "../rpc/org-scope";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { hasTedisWriteAuthorization } from "../rpc/orpc-authorization";
import {
	db,
	isDatabaseBusy,
	KindTally,
	PurgeBudget,
	type PurgeRun,
} from "./os-archived-purge-batch";
import { purgeConversations } from "./os-archived-purge-conversations";
import { purgeOutputs } from "./os-archived-purge-outputs";
import { purgeWorkspaces } from "./os-archived-purge-workspaces";

/**
 * Estimated database and storage calls one purge call may make. D1 allows
 * 1,000 queries per Worker invocation on the paid plan; this leaves room for
 * authentication, auditing and the closing counts.
 */
export const OS_ARCHIVED_PURGE_WORK_BUDGET = 600;
// The MCP gateway gives up on an RPC call after 15 s; stop well before that.
export const OS_ARCHIVED_PURGE_TIME_BUDGET_MS = 5_000;

const PURGE_ORDER: OsArchivedPurgeKind[] = [
	"conversations",
	"outputs",
	"workspaces",
];

export async function purgeArchivedOsItems(
	context: BaseContext,
	input: OsArchivedPurgeInput,
	options: {
		workspacePreferenceNamespace: string;
		workBudget?: number;
		timeBudgetMs?: number;
		now?: () => number;
	},
): Promise<OsArchivedPurgeResult> {
	const organizationId = requireOrgId(context);
	const kinds = new Set(input.kinds);
	if (kinds.has("conversations") && !hasTedisWriteAuthorization(context)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Deleting Home conversations also needs the right to manage tedis (tedis:update)",
		);
	}
	const now = options.now ?? Date.now;
	const run: PurgeRun = {
		context,
		organizationId,
		purgeId: crypto.randomUUID(),
		dryRun: input.dryRun,
		archivedBefore: input.archivedBefore,
		resumeAfter: input.resumeAfter ?? {},
		budget: new PurgeBudget(
			options.workBudget ?? OS_ARCHIVED_PURGE_WORK_BUDGET,
			now() + (options.timeBudgetMs ?? OS_ARCHIVED_PURGE_TIME_BUDGET_MS),
			now,
		),
		workspacePreferenceNamespace: options.workspacePreferenceNamespace,
	};
	const result: OsArchivedPurgeResult = {
		purgeId: run.purgeId,
		dryRun: input.dryRun,
		complete: true,
		stoppedBy: "finished",
	};
	for (const kind of PURGE_ORDER) {
		if (!kinds.has(kind)) continue;
		const tally = new KindTally();
		tally.cursor = run.resumeAfter[kind];
		try {
			if (kind === "conversations") await purgeConversations(run, tally);
			else if (kind === "outputs") await purgeOutputs(run, tally);
			else await purgeWorkspaces(run, tally);
		} catch (error) {
			if (!isDatabaseBusy(error)) throw error;
			run.budget.stoppedBy = "database_busy";
		}
		const page = {
			organizationId,
			afterId: tally.cursor,
			archivedBefore: run.archivedBefore,
		};
		const remaining = tally.finished
			? 0
			: await countRemaining(kind, page, tally.cursor).catch((error) => {
					if (!isDatabaseBusy(error)) throw error;
					// Unknown while the database is busy; at least one item is left.
					return 1;
				});
		result[kind] = tally.result(remaining);
		if (remaining > 0) result.complete = false;
	}
	result.stoppedBy = result.complete ? "finished" : run.budget.stoppedBy;
	return result;

	async function countRemaining(
		kind: (typeof PURGE_ORDER)[number],
		page: {
			organizationId: string;
			afterId: string | undefined;
			archivedBefore: string | undefined;
		},
		cursor: string | undefined,
	): Promise<number> {
		if (kind === "conversations")
			return countArchivedKernelConversationPurgeCandidates(context.db, {
				organizationId,
				afterConversationId: cursor,
				archivedBefore: run.archivedBefore,
			});
		if (kind === "outputs")
			return countArchivedOsOutputPurgeCandidates(db(context), page);
		return countArchivedOsWorkspacePurgeCandidates(db(context), page);
	}
}
