import { coreQueryDb } from "@tedix/db/core-store/scope";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import {
	callRpc,
	RpcCallError,
	serviceBindingFetch,
} from "@tedix/api-client/internal";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import {
	nativeWorkProvenance,
	stampWorkProvenance,
} from "@tedix/context-core/work-provenance";
import {
	getTediRuntimeEncryptedSecret,
	getTediRuntimeRepoConfig,
} from "@tedix/db/queries/tedi-runtime-bootstrap";
import { decryptTediSecret } from "@tedix/db/utils/secrets-encryption";
import { ScopedComputerWorkspace } from "./computer-workspace-scope";
import { RepoStaleRevisionError, RepoTimeoutError } from "./repo-errors";
import { readRepoRevisionExpectation } from "./repo-reads";
import {
	buildRepoCommitPayload,
	classifyRepoCommitRisk,
	readReviewedRepoBase,
} from "./repo-commit";
import { buildRepoCommitDeclaration } from "./repo-commit-declaration";
import { parseRepoCommitFenceDenial } from "./repo-commit-fence-denial";
import { RepoCommitFenceStore } from "./repo-commit-fence-store";
import {
	renderRepoCommitPrivateScanRefusal,
	type RepoCommitPrivateScanEnv,
	scanRepoCommitPrivateRules,
} from "./repo-commit-private-scan";
import { RepoCommitStore } from "./repo-commit-store";
import { parseRepoUrl } from "./repo-url";
import { identityValue } from "./facet-turn-context";
import { type WorkstationTurnContext } from "./workstation-turn-context";
import type { RuntimeRepositoryHost } from "./runtime-repository";
import { repoCommitStatusSnapshot } from "./runtime-repository-commits";

export const runtimeRepositoryCommitPropose = {
	// ── Hybrid-coding Phase 2b-iii: repo_commit PROPOSE ──────────────────────

	/**
	 * Propose a repo_commit: read workspace files, build changeset, park in
	 * DO-SQLite, call proposeRepoCommit on the kernel API, store the returned
	 * approvalRequestId. Reads provider revisions but never publishes here.
	 */
	async repoCommitProposeTool(
		this: RuntimeRepositoryHost,
		input: {
			branch: string;
			message: string;
			paths: string[];
			deletePaths?: string[];
			baseRef?: string;
			openPr?: boolean;
			prBase?: string;
		},
		computer: {
			turnContext: WorkstationTurnContext | null;
			scope?: import("./computer-workspace-scope").ComputerWorkspaceScope;
			workspace: Pick<ScopedComputerWorkspace["workspace"], "readFile">;
			readRepoGit: (
				argv: string[],
			) => Promise<{ stdout: string; exitCode: number }>;
		},
	): Promise<unknown> {
		try {
			// Capture before the first await; approval and drain must keep these exact bytes.
			const message = stampWorkProvenance(
				input.message,
				nativeWorkProvenance(computer.turnContext),
			);
			await this.ensureIdentity();
			const tediId = identityValue(this.state.tediId);
			const orgId = identityValue(this.state.orgId);
			if (!tediId || !orgId)
				return { ok: false, error: "identity_not_resolved" };

			// Load repo_config
			let repoConfig: string | null = null;
			try {
				repoConfig = await getTediRuntimeRepoConfig(
					coreQueryDb(this.env),
					tediId,
				);
			} catch {
				return { ok: false, error: "repo_config_read_failed" };
			}

			if (!repoConfig) return { ok: false, error: "no_repo_config" };

			let cfg: { repoUrl: string; branch?: string } | null = null;
			try {
				const parsed: unknown = JSON.parse(repoConfig);
				if (parsed && typeof parsed === "object") {
					const c = parsed as Record<string, unknown>;
					if (typeof c.repoUrl === "string" && c.repoUrl.trim()) {
						cfg = {
							repoUrl: c.repoUrl,
							branch: typeof c.branch === "string" ? c.branch : undefined,
						};
					}
				}
			} catch {
				return { ok: false, error: "repo_config_read_failed" };
			}
			if (!cfg) return { ok: false, error: "no_repo_config" };

			const parsed = parseRepoUrl(cfg.repoUrl);
			if (!parsed) return { ok: false, error: "invalid_repo_url" };
			const { owner, repo } = parsed;

			const baseRef =
				typeof input.baseRef === "string" && input.baseRef.trim()
					? input.baseRef.trim()
					: (cfg.branch ?? "main");
			const reviewedBaseSha = await readReviewedRepoBase({
				owner,
				repo,
				baseRef,
				git: computer.readRepoGit,
			});
			if (!reviewedBaseSha)
				return {
					ok: false,
					error: "repo_review_base_unavailable",
					instruction:
						"Refresh the configured repository clone before proposing; an unpinned file fallback cannot publish.",
				};
			const encryptedPat = await getTediRuntimeEncryptedSecret(
				coreQueryDb(this.env),
				tediId,
				"GITHUB_PAT",
			);
			const masterKey = (this.env as { SECRETS_MASTER_KEY?: string })
				.SECRETS_MASTER_KEY;
			if (!masterKey || !encryptedPat)
				return { ok: false, error: "no_github_pat" };
			const token = await decryptTediSecret(masterKey, tediId, encryptedPat);
			const revisionExpectation = await readRepoRevisionExpectation(
				{ owner, repo, baseRef, branch: input.branch, token },
				reviewedBaseSha,
			);

			// Read workspace files to build changeset
			const changes: { path: string; content: string | null }[] = [];

			const REPO_PREFIX = "repo/";

			/** Validate a git path derived from a workspace path input.
			 * Must be non-empty, must not start with '/', and must contain no
			 * dot-segment ("." / "..") components — mirrors repo-load.ts.
			 */
			function validateGitPath(
				wsPath: string,
			): { gitPath: string } | { ok: false; error: string; path: string } {
				const gitPath = wsPath.startsWith(REPO_PREFIX)
					? wsPath.slice(REPO_PREFIX.length)
					: wsPath;
				if (
					gitPath === "" ||
					gitPath.startsWith("/") ||
					gitPath
						.split("/")
						.some((seg) => seg === "" || seg === "." || seg === "..")
				) {
					return { ok: false, error: "invalid_path", path: wsPath };
				}
				return { gitPath };
			}

			for (const wsPath of input.paths) {
				const validated = validateGitPath(wsPath);
				if ("ok" in validated) return validated;
				const { gitPath } = validated;
				let content: string | null = null;
				try {
					content = await computer.workspace.readFile(`repo/${gitPath}`);
				} catch {
					return { ok: false, error: "workspace_read_failed", path: wsPath };
				}
				changes.push({ path: gitPath, content });
			}

			for (const wsPath of input.deletePaths ?? []) {
				const validated = validateGitPath(wsPath);
				if ("ok" in validated) return validated;
				changes.push({ path: validated.gitPath, content: null });
			}

			if (changes.length === 0) return { ok: false, error: "no_changes" };

			// The private customer rules a human push to canonical Tedix needs.
			// Applied here, outside the shared workstation, for one organization.
			const privateScan = scanRepoCommitPrivateRules(
				this.env as RepoCommitPrivateScanEnv,
				{ orgId, owner, repo, message, changes },
			);
			if (!privateScan.ok)
				return {
					ok: false,
					error: "push_gate_failed",
					gateOutput: renderRepoCommitPrivateScanRefusal(privateScan),
					instruction:
						"The private scan refused these changes. Fix the cause and propose again; do not retry unchanged.",
				};

			// The gate a human push gets. Refuse the proposal on a failure, and
			// hand back the gate's own output as the reason.
			const gate = await this.runRepoCommitGate(
				{
					owner,
					repo,
					baseSha: reviewedBaseSha,
					changes,
					sourceScope: computer.scope,
				},
				computer.turnContext,
			);
			if (!gate.ok || !gate.validation)
				return {
					ok: false,
					error: "push_gate_failed",
					gateOutput: gate.output,
					instruction: gate.ran
						? "The repo gates refused these changes. Fix the cause and propose again; do not retry unchanged."
						: "The repo gate did not run. Restore the validation surface or use native Git with its pre-push hook; do not retry unchanged.",
				};

			if (
				(await readReviewedRepoBase({
					owner,
					repo,
					baseRef,
					git: computer.readRepoGit,
				})) !== reviewedBaseSha ||
				(await Promise.all(
					changes
						.filter((change) => change.content !== null)
						.map(
							async (change) =>
								(await computer.workspace.readFile(`repo/${change.path}`)) ===
								change.content,
						),
				).then((matches) => matches.some((matches) => !matches)))
			) {
				return {
					ok: false,
					error: "repo_validation_stale",
					instruction:
						"The checkout changed during validation. Validate and propose the current files again.",
				};
			}

			revisionExpectation.exactTreeValidation = gate.validation;
			const riskTier = classifyRepoCommitRisk({
				baseRef,
				branch: input.branch,
			});

			// A direct operator MCP call has no cognitive turn. Give it a distinct
			// explicit owner; never borrow another concurrent chat's binding.
			const ownerContext = computer.turnContext
				? { ...computer.turnContext }
				: null;
			if (ownerContext && (!ownerContext.conversationId || !ownerContext.runId))
				return { ok: false, error: "repo_commit_owner_missing" };
			const conversationId =
				ownerContext?.conversationId ??
				buildTediConversationId({
					tediRef: this.state.slug || tediId,
					sessionKey: "__operator:repo",
				});
			const executionLedgerId = crypto.randomUUID();
			await this.ctx.storage.put(`repo-commit-owner:${executionLedgerId}`, {
				conversationId,
				runId:
					ownerContext?.runId ?? `system:${tediId}:repo:${executionLedgerId}`,
			});

			// Declare exactly what this proposal asks to publish — an exact
			// content fingerprint over the ordered changeset plus the full push
			// target — BEFORE parking the changeset it constrains. The publish
			// fence refuses any push that does not match this declaration, so a
			// row that is parked without one can never be published.
			//
			// This is the ONLY place the fingerprint is computed. The same value
			// goes into the tedi's own DO store AND onto the operator approval in
			// D1, so the two can never drift apart into a "valid here, invalid
			// there" disagreement that would strand every publish.
			const fenceStore = new RepoCommitFenceStore(this.getSqlRunner());
			const declaration = await buildRepoCommitDeclaration({
				target: {
					owner,
					repo,
					baseRef,
					branch: input.branch,
					message,
					openPr: input.openPr ?? false,
					prBase: input.prBase ?? null,
					revisionExpectation,
				},
				changes,
			});
			fenceStore.declare(executionLedgerId, declaration);

			const payload = buildRepoCommitPayload({
				organizationId: orgId,
				tediId,
				conversationId,
				homeRunId: null,
				owner,
				repo,
				baseRef,
				branch: input.branch,
				message,
				openPr: input.openPr ?? false,
				prBase: input.prBase ?? null,
				changeSet: { changes },
				changeFingerprint: declaration.fingerprint,
				revisionExpectation,
				executionLedgerId,
			});

			// Park full changeset in DO-SQLite (never surfaces in proposal)
			const store = new RepoCommitStore(this.getSqlRunner());
			store.park({
				id: executionLedgerId,
				owner,
				repo,
				baseRef,
				branch: input.branch,
				message,
				changesJson: JSON.stringify({ changes, revisionExpectation }),
				openPr: input.openPr ?? false,
				prBase: input.prBase ?? null,
				riskTier,
			});

			// Propose to kernel
			if (!this.env.API_SERVICE) {
				store.markError(executionLedgerId, "API_SERVICE binding unavailable");
				return { ok: false, error: "api_service_unavailable" };
			}

			let proposeData: {
				approvalRequestId?: string;
				status?: string;
				autoResolved?: boolean;
			};
			try {
				proposeData = await callRpc(
					"kernelRuntime/proposeRepoCommit",
					{
						tediId,
						orgId,
						conversationId,
						owner,
						repo,
						baseRef,
						branch: input.branch,
						message,
						openPr: input.openPr ?? false,
						prBase: input.prBase ?? null,
						changeSummary: payload.changeSummary,
						changeFingerprint: payload.changeFingerprint,
						revisionExpectation,
						executionLedgerId,
						riskTier,
					},
					{
						apiUrl: "https://api",
						fetch: serviceBindingFetch(this.env.API_SERVICE),
						headers: {
							"X-Service-Binding": "true",
							"X-Tedix-Org-Id": orgId,
						},
					},
				);
			} catch (error) {
				if (error instanceof RpcCallError) {
					store.markError(
						executionLedgerId,
						`propose_api_error:${error.status}`,
					);
					return {
						ok: false,
						error: "propose_api_error",
						status: error.status,
						detail: error.detail.slice(0, 200),
					};
				}
				store.markError(executionLedgerId, "propose_fetch_failed");
				return { ok: false, error: "propose_fetch_failed" };
			}
			const approvalRequestId =
				typeof proposeData.approvalRequestId === "string"
					? proposeData.approvalRequestId
					: null;
			const approvalStatus =
				typeof proposeData.status === "string" ? proposeData.status : "pending";

			if (approvalRequestId) {
				store.updateApprovalId(executionLedgerId, approvalRequestId);
			}

			if (approvalStatus === "approved") {
				const beforeDrain = store.get(executionLedgerId);
				await this.drainPendingRepoCommits();
				const afterDrain = store.get(executionLedgerId);
				const evidenceEvent = afterDrain
					? await this.recordRepoCommitDrainedEvent(afterDrain)
					: { status: "skipped" as const };
				// A fence refusal is NOT a commit that happened to fail: it is the
				// gate declining to publish. Return it in a shape the model cannot
				// read as success — ok:false, no commitSha, an explicit denial
				// reason.
				const denial = parseRepoCommitFenceDenial(afterDrain?.error);
				if (denial) {
					return {
						ok: false,
						denied: true,
						published: false,
						status: "denied",
						error: "repo_commit_publish_denied",
						deniedBy: "repo_commit_publish_fence",
						deniedCode: denial.code,
						deniedReason: denial.reason,
						approvalRequestId,
						executionLedgerId,
						branch: input.branch,
						riskTier,
						declaredFingerprint: declaration.fingerprint,
						before: repoCommitStatusSnapshot(beforeDrain),
						after: repoCommitStatusSnapshot(afterDrain),
					};
				}
				return {
					ok: true,
					denied: false,
					published: afterDrain?.status === "committed",
					declaredFingerprint: declaration.fingerprint,
					status:
						afterDrain?.status === "committed"
							? "committed"
							: afterDrain?.status === "error"
								? "error"
								: "approved",
					approvalRequestId,
					executionLedgerId,
					branch: input.branch,
					riskTier,
					fileCount: changes.length,
					autoDrained: true,
					before: repoCommitStatusSnapshot(beforeDrain),
					after: repoCommitStatusSnapshot(afterDrain),
					...(afterDrain?.commitSha ? { commitSha: afterDrain.commitSha } : {}),
					...(afterDrain?.prUrl ? { prUrl: afterDrain.prUrl } : {}),
					evidenceEventStatus: evidenceEvent.status,
					...(evidenceEvent.eventId
						? { evidenceEventId: evidenceEvent.eventId }
						: {}),
					...(evidenceEvent.error
						? { evidenceEventError: evidenceEvent.error }
						: {}),
				};
			}

			return {
				ok: true,
				denied: false,
				published: false,
				status:
					approvalStatus === "approved" ? "approved" : "awaiting_approval",
				approvalRequestId,
				executionLedgerId,
				branch: input.branch,
				riskTier,
				fileCount: changes.length,
				declaredFingerprint: declaration.fingerprint,
			};
		} catch (err) {
			if (err instanceof RepoStaleRevisionError)
				return {
					ok: false,
					error: "repo_revision_stale",
					instruction: err.message,
				};
			if (err instanceof RepoTimeoutError)
				return { ok: false, error: "github_timeout", retryable: true };
			console.warn("[repo_commit] unexpected error in propose", {
				exception: exceptionTopology(err),
			});
			return { ok: false, error: "repo_commit_propose_failed" };
		}
	},
};
