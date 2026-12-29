import {
	lacksWorkCatalogScope,
	workCatalogScopeMessage,
} from "./external-agent-work-scopes";
import { recordSessionScope } from "./session-scope";
import { fileNativeBootstrapCache } from "./native-bootstrap-cache";
import type { TedixHomeClient } from "./home-client";
import type { AuthResolution, CliOptions } from "./shared";
import { runWork } from "./work";
import { createFileWorkAttemptStore } from "./work-attempt-store";
import { organizationScopedAttemptStore } from "./organization-target";
import type { ColorMode } from "./terminal";

export async function runWorkCommand(
	client: TedixHomeClient,
	options: CliOptions,
	color: ColorMode,
	workspaceName: string,
	targetWorkspace: string,
	auth: AuthResolution,
	canRecordScope: boolean,
	signal: AbortSignal,
) {
	if (auth.scopes && lacksWorkCatalogScope(auth.scopes))
		throw new Error(workCatalogScopeMessage(workspaceName, auth.scopes));
	// Typed Work calls use the authenticated gateway's configured native
	// catalog. The selected organization headers are already attached.
	process.exitCode = await runWork(options.prompt?.trim() ?? "", {
		recordScope: (scope) => {
			if (canRecordScope)
				recordSessionScope({
					workspace: workspaceName,
					organization: options.organization,
					...scope,
				});
		},
		client,
		color,
		json: options.json,
		workspace: workspaceName,
		organizationSelector: options.organization,
		authSource: auth.source,
		discardCredential: auth.discardCredential,
		mcpUrl: options.url,
		bootstrapCache: fileNativeBootstrapCache(),
		nativeCacheScope: JSON.stringify([targetWorkspace, auth.source]),
		signal,
		attemptStore: organizationScopedAttemptStore(
			createFileWorkAttemptStore(),
			targetWorkspace,
		),
		work: {
			...(options.workCommand ? { command: options.workCommand } : {}),
			...(options.flowWatch !== undefined ? { watch: options.flowWatch } : {}),
			...(options.workAs ? { as: options.workAs } : {}),
			...(options.workHost ? { host: options.workHost } : {}),
			...(options.workLaunch ? { launch: true } : {}),
			...(options.workRepoKey !== undefined
				? { repoKey: options.workRepoKey }
				: {}),
			...(options.workPaths !== undefined ? { paths: options.workPaths } : {}),
			...(options.workChangesFrom !== undefined
				? { changesFrom: options.workChangesFrom }
				: {}),
			...(options.workTools !== undefined ? { tools: options.workTools } : {}),
			...(options.workProject ? { project: options.workProject } : {}),
			...(options.search !== undefined ? { search: options.search } : {}),
			...(options.workParent !== undefined
				? { parent: options.workParent }
				: {}),
			...(options.workEpic !== undefined ? { epic: options.workEpic } : {}),
			...(options.workDisposition
				? { disposition: options.workDisposition }
				: {}),
			...(options.workMine ? { mine: true } : {}),
			...(options.all ? { all: true } : {}),
			...(options.workReason ? { reason: options.workReason } : {}),
			...(options.workOf ? { of: options.workOf } : {}),
			...(options.workNote ? { note: options.workNote } : {}),
			...(options.workEvent ? { event: options.workEvent } : {}),
			...(options.workCampaign ? { campaign: options.workCampaign } : {}),
			...(options.workContentIds ? { contentIds: options.workContentIds } : {}),
			...(options.workValidUntil ? { validUntil: options.workValidUntil } : {}),
			...(options.workEvidence ? { evidence: options.workEvidence } : {}),
			...(options.workDoneWhen ? { doneWhen: options.workDoneWhen } : {}),
			...(options.workInput ? { input: options.workInput } : {}),
			...(options.workTaskContract
				? { taskContract: options.workTaskContract }
				: {}),
			...(options.workOutcome ? { outcome: options.workOutcome } : {}),
			...(options.workCommits?.length ? { commit: options.workCommits } : {}),
			...(options.workClaimKey ? { claimKey: options.workClaimKey } : {}),
			...(options.workEvidenceKind
				? { evidenceKind: options.workEvidenceKind }
				: {}),
			...(options.workEvidenceMediaType
				? { evidenceMediaType: options.workEvidenceMediaType }
				: {}),
			...(options.workEvidenceLabel
				? { evidenceLabel: options.workEvidenceLabel }
				: {}),
			...(options.workEvidenceMetadata
				? { evidenceMetadata: options.workEvidenceMetadata }
				: {}),
			...(options.workNoDeliver ? { noDeliver: true } : {}),
			...(options.idempotencyKey
				? { idempotencyKey: options.idempotencyKey }
				: {}),
			...(options.workDesc ? { desc: options.workDesc } : {}),
			...(options.workTitle !== undefined ? { title: options.workTitle } : {}),
			...(options.workExpectedVersion
				? { expectedVersion: options.workExpectedVersion }
				: {}),
			...(options.workRisk ? { risk: options.workRisk } : {}),
			...(options.workTaskDeadline
				? { taskDeadline: options.workTaskDeadline }
				: {}),
			...(options.workRenewPurpose ? { renewPurpose: true } : {}),
			...(options.workOnlyExecutor ? { onlyExecutor: true } : {}),
			...(options.workDescriptionFile !== undefined
				? { descriptionFile: options.workDescriptionFile }
				: {}),
			...(options.workOwner ? { owner: options.workOwner } : {}),
			...(options.workKind ? { kind: options.workKind } : {}),
			...(options.workPriority ? { priority: options.workPriority } : {}),
			...(options.workReviewPolicy === undefined
				? {}
				: { reviewPolicy: options.workReviewPolicy }),
			...(options.workApprovalReviewer === undefined
				? {}
				: { approvalReviewer: options.workApprovalReviewer }),
			...(options.workObjective ? { objective: options.workObjective } : {}),
			...(options.workClass ? { workClass: options.workClass } : {}),
			...(options.workExpires ? { expires: options.workExpires } : {}),
			...(options.workExecutor ? { executor: options.workExecutor } : {}),
			...(options.workModel ? { model: options.workModel } : {}),
			...(options.workExecutorTedi
				? { executorTedi: options.workExecutorTedi }
				: {}),
			...(options.workWorktree ? { worktree: true } : {}),
			...(options.workLane ? { lane: true } : {}),
			...(options.workInterrupt ? { interrupt: true } : {}),
			...(options.workWorktreeRoot
				? { worktreeRoot: options.workWorktreeRoot }
				: {}),
			...(options.workSession ? { session: options.workSession } : {}),
			since: options.workSince,
			until: options.workUntil,
			changedSince: options.workChangedSince,
			changedUntil: options.workChangedUntil,
			...(options.workReadiness ? { readiness: options.workReadiness } : {}),
			...(options.cursor ? { cursor: options.cursor } : {}),
			...(options.workVia ? { via: options.workVia } : {}),
			...(options.workTo ? { to: options.workTo } : {}),
			...(options.workDone ? { done: options.workDone } : {}),
			...(options.workOperatorOverride ? { operatorOverride: true } : {}),
			...(options.workContradicts ? { contradicts: true } : {}),
			...(options.workChangesQuestion ? { changesQuestion: true } : {}),
			editComment: options.workEditComment,
			deleteComment: options.workDeleteComment,
			...(options.limit ? { limit: options.limit } : {}),
			...(options.offset ? { offset: options.offset } : {}),
		},
	});
	if (process.exitCode === 0 && canRecordScope)
		recordSessionScope({
			workspace: workspaceName,
			organization: options.organization,
			...(options.workProject ? { projectId: options.workProject } : {}),
		});
}
