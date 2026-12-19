import { listKernelConversationGrantsByConversation } from "@tedix/db/queries/kernel-conversation-access";
import {
	listArchivedKernelConversationPurgeCandidates,
	listKernelConversationIdsWithActiveRuns,
	purgeKernelConversations,
} from "@tedix/db/queries/kernel-conversations/purge";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { HOME_MAIN_CONVERSATION_ID } from "../rpc/routers/kernel/conversation-index";
import { deleteConversationHarnessSubjectTraceBundleArchives } from "./harness-subject-trace-bundle-archive";
import { cleanupExactKernelToolResults } from "./kernel-tool-result-retention";
import {
	canSee,
	db,
	deletionAudit,
	isDatabaseBusy,
	type KindTally,
	PAGE_SIZE,
	type PurgeRun,
} from "./os-archived-purge-batch";
import { requireWorkspaceCollaboratorAccess } from "./workspace-collaborator-access";

const ACCESS_RANK = { read: 1, edit: 2, owner: 3 } as const;

/** Same rules as `kernelRuntime.deleteConversation`, minus cancelling runs. */
export async function purgeConversations(run: PurgeRun, tally: KindTally) {
	const { context, organizationId } = run;
	const callerId = context.descopeUserId ?? context.user?.sub ?? null;
	const workspaceChat = new Map<string, boolean>();
	while (run.budget.take(4)) {
		const page = await listArchivedKernelConversationPurgeCandidates(
			context.db,
			{
				organizationId,
				afterConversationId: tally.cursor,
				archivedBefore: run.archivedBefore,
				limit: PAGE_SIZE,
			},
		);
		if (page.length === 0) {
			tally.finished = true;
			return;
		}
		const ids = page.map((row) => row.conversationId);
		const [grants, activeRuns] = await Promise.all([
			listKernelConversationGrantsByConversation(context.db, {
				organizationId,
				conversationIds: ids,
			}),
			listKernelConversationIdsWithActiveRuns(context.db, {
				organizationId,
				conversationIds: ids,
			}),
		]);
		const eligible: string[] = [];
		/** Where this page's eligible items begin, to leave them for the next call. */
		let beforeEligible = tally.cursor;
		let stopped = false;
		for (const row of page) {
			const id = row.conversationId;
			const checksWorkspace =
				context.authType === "user" &&
				row.workspaceId !== null &&
				!workspaceChat.has(row.workspaceId);
			if (!run.budget.take(checksWorkspace ? 3 : 0)) {
				stopped = true;
				break;
			}
			const rows = grants.get(id) ?? [];
			const best = rows
				.filter((grant) => grant.granteeDescopeUserId === callerId?.trim())
				.reduce((top, grant) => Math.max(top, ACCESS_RANK[grant.access]), 0);
			if (id === HOME_MAIN_CONVERSATION_ID) tally.skip(id, "main_thread");
			else if (row.pinnedAt !== null) tally.skip(id, "pinned");
			else if (activeRuns.has(id)) tally.skip(id, "active_run");
			else if (rows.length > 0 && best < ACCESS_RANK.edit)
				tally.skip(id, "no_access");
			else if (context.authType === "user" && row.workspaceId !== null) {
				const workspaceId = row.workspaceId;
				let allowed = workspaceChat.get(workspaceId);
				if (allowed === undefined) {
					allowed = await canSee(async () => {
						await requireWorkspaceCollaboratorAccess(
							context,
							workspaceId,
							"app.chat",
						);
					});
					workspaceChat.set(workspaceId, allowed);
				}
				if (allowed) {
					if (eligible.length === 0) beforeEligible = tally.cursor;
					tally.pass(id);
					eligible.push(id);
				} else tally.skip(id, "no_access");
			} else {
				if (eligible.length === 0) beforeEligible = tally.cursor;
				tally.pass(id);
				eligible.push(id);
			}
		}
		if (!run.dryRun && eligible.length > 0) {
			if (!run.budget.take(1)) {
				// Nothing was deleted: resume before them instead of passing them by.
				for (const id of eligible) tally.withdraw(id);
				tally.cursor = beforeEligible;
				return;
			}
			try {
				const purged = await purgeKernelConversations(context.db, {
					organizationId,
					conversationIds: eligible,
					deletedAt: new Date().toISOString(),
					clearSessionPolicies: true,
					auditEvents: deletionAudit(
						run,
						"kernel.conversation.deleted",
						"kernel_conversation",
						eligible,
					),
				});
				tally.deleted += eligible.length;
				await cleanupToolResults(run, purged.evictedToolResults);
				await cleanupSubjectTraceBundleCopies(run, organizationId, eligible);
			} catch (error) {
				if (isDatabaseBusy(error)) {
					for (const id of eligible) tally.withdraw(id);
					tally.cursor = beforeEligible;
					run.budget.stoppedBy = "database_busy";
					return;
				}
				console.warn("[OsArchivedPurge] conversation purge failed", {
					purgeId: run.purgeId,
					count: eligible.length,
					exception: safeExceptionTopology(error),
				});
				for (const id of eligible) tally.unpass(id, "failed");
			}
		}
		if (stopped) return;
		if (page.length < PAGE_SIZE) {
			tally.finished = true;
			return;
		}
	}
}

/**
 * Removes stored tool results the purge evicted, as far as the budget allows.
 * Anything left stays evicted and the daily retention sweep removes it.
 */
async function cleanupToolResults(
	run: PurgeRun,
	rows: Awaited<
		ReturnType<typeof purgeKernelConversations>
	>["evictedToolResults"],
) {
	const bucket = run.context.env.TEDI_R2_BUCKET;
	if (!bucket || rows.length === 0) return;
	let affordable = 0;
	while (affordable < rows.length && run.budget.take(2)) affordable++;
	if (affordable === 0) return;
	await cleanupExactKernelToolResults({
		db: db(run.context),
		bucket,
		rows: rows.slice(0, affordable),
	}).catch((error) => {
		console.warn("[OsArchivedPurge] tool result cleanup failed", {
			purgeId: run.purgeId,
			exception: safeExceptionTopology(error),
		});
	});
}

async function cleanupSubjectTraceBundleCopies(
	run: PurgeRun,
	organizationId: string,
	conversationIds: string[],
) {
	const bucket = run.context.env.TEDI_R2_BUCKET;
	if (!bucket) return;
	let affordable = 0;
	while (affordable < conversationIds.length && run.budget.take(1))
		affordable++;
	await deleteConversationHarnessSubjectTraceBundleArchives(
		bucket,
		organizationId,
		conversationIds.slice(0, affordable),
	).catch((error) => {
		console.warn("[OsArchivedPurge] trace bundle copy cleanup failed", {
			purgeId: run.purgeId,
			exception: safeExceptionTopology(error),
		});
	});
}
