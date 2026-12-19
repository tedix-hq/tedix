import { coreQueryDb } from "@tedix/db/core-store/scope";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import {
	getTediRuntimeApproval,
	getTediRuntimeEncryptedSecret,
	updateTediRuntimeApprovalResolution,
} from "@tedix/db/queries/tedi-runtime-bootstrap";
import { decryptTediSecret } from "@tedix/db/utils/secrets-encryption";
import { buildRunId } from "./ledger-turn-identity";
import {
	commitRepoChanges as repoApiCommitChanges,
	openPullRequest as repoApiOpenPullRequest,
} from "./repo-writes";
import {
	executeRepoCommitFromLedger,
	REPO_COMMIT_WRITE_KIND,
	type RepoCommitExecuteResult,
	parseRepoCommitLedgerRevisionExpectation,
} from "./repo-commit";
import { drainRepoCommits } from "./repo-commit-drain";
import {
	buildRepoCommitDrainedEvent,
	type RepoCommitDrainedEvent,
} from "./repo-commit-drain-event";
import { parseRepoCommitLedgerChanges } from "./repo-commit-declaration";
import { authorizeRepoCommitPublish } from "./repo-commit-fence";
import {
	parseRepoCommitFenceDenial,
	repoCommitFenceDenialError,
} from "./repo-commit-fence-denial";
import { RepoCommitFenceStore } from "./repo-commit-fence-store";
import {
	renderRepoCommitPrivateScanRefusal,
	type RepoCommitPrivateScanEnv,
	scanRepoCommitPrivateRules,
} from "./repo-commit-private-scan";
import { type RepoCommitRow, RepoCommitStore } from "./repo-commit-store";
import { identityValue } from "./facet-turn-context";
import type { RuntimeRepositoryHost } from "./runtime-repository";

export function repoCommitStatusSnapshot(
	row: RepoCommitRow | null,
): Record<string, unknown> | null {
	if (!row) return null;
	return {
		id: row.id,
		approvalRequestId: row.approvalRequestId,
		owner: row.owner,
		repo: row.repo,
		baseRef: row.baseRef,
		revisionExpectation: parseRepoCommitLedgerRevisionExpectation(
			row.changesJson,
		),
		branch: row.branch,
		message: row.message,
		openPr: row.openPr === 1,
		prBase: row.prBase,
		riskTier: row.riskTier,
		status: row.status,
		commitSha: row.commitSha,
		prUrl: row.prUrl,
		error: row.error,
		createdAt: new Date(row.createdAt).toISOString(),
		updatedAt: new Date(row.updatedAt).toISOString(),
	};
}

export const runtimeRepositoryCommits = {
	/**
	 * Drain pending repo_commit approvals at the start of each turn.
	 * Fail-soft — never throws out of beforeTurn.
	 */
	async drainPendingRepoCommits(this: RuntimeRepositoryHost): Promise<void> {
		// beforeTurn runs before message identity hints are applied; for a DO
		// addressed by its isolateAgentId, this.state.tediId can still be empty
		// here. Discover its unique canonical physical owner from D1.
		let tediId = identityValue(this.state.tediId);
		let orgId = identityValue(this.state.orgId);
		if (!tediId) {
			const resolved = await this.resolveIdentityFromD1();
			tediId = resolved?.tediId;
			orgId = resolved?.orgId;
		}
		if (!tediId) return;

		const store = new RepoCommitStore(this.getSqlRunner());
		const masterKey = (this.env as { SECRETS_MASTER_KEY?: string })
			.SECRETS_MASTER_KEY;
		const db = coreQueryDb(this.env);

		await drainRepoCommits({
			store,
			tediId,
			getStatus: async ({ approvalRequestId, tediId: tid }) => {
				// Read the approval status directly from D1. The DO already reads
				// main D1 (tedi_secrets); a direct read avoids a fragile
				// beforeTurn service-binding subrequest that does not reliably
				// resolve outside an active request context.
				try {
					const r = await getTediRuntimeApproval(db, approvalRequestId);
					if (!r || r.tediId !== tid) return { status: "pending" };
					const kind = (JSON.parse(r.payload) as { kind?: unknown })?.kind;
					if (kind !== REPO_COMMIT_WRITE_KIND) return { status: "pending" };
					return { status: r.status, resolution: r.resolution };
				} catch (err) {
					console.warn("[repo_commit_drain] approval read failed", {
						approvalRequestId,
						exception: exceptionTopology(err),
					});
					return { status: "pending" };
				}
			},
			executeRow: async (row) => {
				// ── Publish fence ────────────────────────────────────────────
				// The approved action and the bytes that move must be the same
				// thing. Re-read the operator approval from D1 HERE, at publish
				// time, and check it against the changeset this row is about to
				// push and the declaration recorded when it was proposed.
				// Fail-closed: undeclared, mismatched or unverifiable is refused
				// before any byte reaches GitHub, and the row goes terminal.
				const fenceStore = new RepoCommitFenceStore(this.getSqlRunner());
				let approvalPayloadJson: string | null = null;
				if (row.approvalRequestId) {
					try {
						const approvalRow = await getTediRuntimeApproval(
							db,
							row.approvalRequestId,
						);
						approvalPayloadJson =
							approvalRow && approvalRow.tediId === tediId
								? approvalRow.payload
								: null;
					} catch (err) {
						console.warn("[repo_commit_drain] approval read failed", {
							approvalRequestId: row.approvalRequestId,
							exception: exceptionTopology(err),
						});
						approvalPayloadJson = null;
					}
				}
				const verdict = await authorizeRepoCommitPublish({
					ledgerId: row.id,
					approvalRequestId: row.approvalRequestId,
					approvalPayloadJson,
					declarationJson: fenceStore.getDeclarationJson(row.id),
					target: {
						owner: row.owner,
						repo: row.repo,
						baseRef: row.baseRef,
						branch: row.branch,
						message: row.message,
						openPr: row.openPr === 1,
						prBase: row.prBase,
						revisionExpectation: parseRepoCommitLedgerRevisionExpectation(
							row.changesJson,
						),
					},
					changesJson: row.changesJson,
				});

				// Re-scan the exact bytes about to move; rules or org scope may have
				// changed since the proposal.
				const privateScan = verdict.authorized
					? scanRepoCommitPrivateRules(this.env as RepoCommitPrivateScanEnv, {
							orgId,
							owner: row.owner,
							repo: row.repo,
							message: row.message,
							changes: parseRepoCommitLedgerChanges(row.changesJson) ?? [],
						})
					: null;
				let __r: RepoCommitExecuteResult;
				let commitSha: string | undefined;
				if (!verdict.authorized) {
					console.warn(
						`[repo_commit_fence] publish REFUSED row=${row.id} code=${verdict.code}`,
					);
					__r = {
						ok: false,
						error: verdict.reason,
						code: repoCommitFenceDenialError(verdict.code),
					};
				} else if (privateScan && !privateScan.ok) {
					console.warn(
						`[repo_commit_private_scan] publish REFUSED row=${row.id} code=${privateScan.error}`,
					);
					__r = {
						ok: false,
						error: renderRepoCommitPrivateScanRefusal(privateScan),
						code: privateScan.error,
					};
				} else {
					__r = await executeRepoCommitFromLedger({
						deps: {
							decryptPat: async () => {
								if (!masterKey) return null;
								try {
									const encryptedValue = await getTediRuntimeEncryptedSecret(
										db,
										tediId,
										"GITHUB_PAT",
									);
									if (!encryptedValue) return null;
									return decryptTediSecret(masterKey, tediId, encryptedValue);
								} catch {
									return null;
								}
							},
							commitRepoChanges: repoApiCommitChanges,
							openPullRequest: repoApiOpenPullRequest,
						},
						row,
					});
					commitSha = __r.ok ? __r.commitSha : __r.detail?.commitSha;
					if (commitSha) {
						// Bind the declaration to the commit it actually produced.
						try {
							fenceStore.recordPublishedCommit(row.id, commitSha);
						} catch (err) {
							console.warn("[repo_commit_fence] recordPublishedCommit failed", {
								exception: exceptionTopology(err),
							});
						}
					}
				}
				if (row.approvalRequestId) {
					// ONE typed final-outcome write (adoption-review backlog #12): the
					// human-readable disposition for the approval row — this string is
					// surfaced verbatim in approval notifications (approval-workflow.ts
					// renders `resolution` as the "Note"), so no debug prefix soup.
					// Full drain detail rides the recordRepoCommitDrainedEvent
					// runtime-event channel, not this column.
					const note = __r.ok
						? `repo_commit committed: ${__r.commitSha}`
						: commitSha
							? `repo_commit committed: ${commitSha}; pull request creation failed (${__r.code})`
							: `repo_commit failed (${__r.code}): ${__r.error}`;
					await updateTediRuntimeApprovalResolution(
						db,
						row.approvalRequestId,
						note.slice(0, 300),
					).catch(() => {});
				}
				return { ...__r, commitSha };
			},
		});
	},
	async recordRepoCommitDrainedEvent(
		this: RuntimeRepositoryHost,
		row: RepoCommitRow,
	): Promise<{
		error?: string;
		eventId?: string;
		status: "recorded" | "failed" | "skipped";
	}> {
		if (row.status !== "committed" || !row.commitSha)
			return { status: "skipped" };
		const tediId = identityValue(this.state.tediId);
		if (!tediId) return { status: "skipped" };
		const platform = await this.getPlatformClient();
		if (!platform) return { status: "skipped" };
		const owner = await this.ctx.storage.get<{
			conversationId: string;
			runId: string;
		}>(`repo-commit-owner:${row.id}`);
		if (!owner?.conversationId || !owner.runId)
			return { status: "failed", error: "repo_commit_owner_missing" };
		const conversationId = owner.conversationId;
		const runId = buildRunId(tediId, `repo_commit_${row.id}`, "repo");
		const event = buildRepoCommitDrainedEvent({
			conversationId,
			createdAt: new Date().toISOString(),
			drainedAt: new Date().toISOString(),
			row: row as RepoCommitRow & { commitSha: string },
			runId,
			tediId,
		});
		try {
			await platform.recordRuntimeEvent(event as RepoCommitDrainedEvent);
			return { eventId: event.id, status: "recorded" };
		} catch (error) {
			return {
				eventId: event.id,
				status: "failed",
				error: error instanceof Error ? error.message : String(error),
			};
		}
	},
	async repoCommitDrainTool(
		this: RuntimeRepositoryHost,
		input: {
			approvalRequestId?: string;
			executionLedgerId?: string;
		},
	): Promise<unknown> {
		await this.ensureIdentity();
		const store = new RepoCommitStore(this.getSqlRunner());
		const before = input.executionLedgerId
			? store.get(input.executionLedgerId)
			: input.approvalRequestId
				? store.getByApprovalRequestId(input.approvalRequestId)
				: null;
		await this.drainPendingRepoCommits();
		const after = input.executionLedgerId
			? store.get(input.executionLedgerId)
			: input.approvalRequestId
				? store.getByApprovalRequestId(input.approvalRequestId)
				: before
					? store.get(before.id)
					: null;
		const evidenceEvent = after
			? await this.recordRepoCommitDrainedEvent(after)
			: { status: "skipped" as const };
		// A publish refused by the fence must never resolve like a publish that
		// happened: ok:false and an explicit denial.
		const denial = parseRepoCommitFenceDenial(after?.error);
		return {
			ok: denial ? false : after !== null || before !== null,
			denied: denial !== null,
			published: after?.status === "committed",
			drained: true,
			before: repoCommitStatusSnapshot(before),
			after: repoCommitStatusSnapshot(after),
			evidenceEventStatus: evidenceEvent.status,
			...(evidenceEvent.eventId
				? { evidenceEventId: evidenceEvent.eventId }
				: {}),
			...(evidenceEvent.error
				? { evidenceEventError: evidenceEvent.error }
				: {}),
			...(after === null && before === null
				? { error: "repo_commit_execution_not_found" }
				: {}),
			...(denial
				? {
						error: "repo_commit_publish_denied",
						deniedBy: "repo_commit_publish_fence",
						deniedCode: denial.code,
						deniedReason: denial.reason,
					}
				: {}),
		};
	},
	async repoCommitStatusTool(
		this: RuntimeRepositoryHost,
		input: {
			approvalRequestId?: string;
			executionLedgerId?: string;
		},
	): Promise<unknown> {
		await this.ensureIdentity();
		const store = new RepoCommitStore(this.getSqlRunner());
		const row = input.executionLedgerId
			? store.get(input.executionLedgerId)
			: input.approvalRequestId
				? store.getByApprovalRequestId(input.approvalRequestId)
				: null;
		const status = row?.status ?? null;
		const denial = parseRepoCommitFenceDenial(row?.error);
		const fence = row
			? new RepoCommitFenceStore(this.getSqlRunner()).get(row.id)
			: null;
		return {
			ok: row !== null,
			status: denial ? "denied" : status,
			committed: status === "committed",
			denied: denial !== null,
			declared: fence !== null,
			...(fence?.publishedCommitSha
				? { publishedCommitSha: fence.publishedCommitSha }
				: {}),
			terminal:
				status === "committed" || status === "error" || status === "abandoned",
			row: repoCommitStatusSnapshot(row),
			...(row === null ? { error: "repo_commit_execution_not_found" } : {}),
			...(denial
				? {
						error: "repo_commit_publish_denied",
						deniedBy: "repo_commit_publish_fence",
						deniedCode: denial.code,
						deniedReason: denial.reason,
					}
				: {}),
		};
	},
};
