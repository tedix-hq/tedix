import { readEvaluationInstructions } from "./evaluation-context";
import { tool, type ToolSet } from "ai";
import * as z from "zod";
import { recordDeliverableArtifact } from "./deliverable-artifact-recorder";
import {
	ARTIFACT_WRITE_MAX_BYTES,
	TEDIX_ARTIFACTS_NAMESPACE_PRODUCTION,
} from "./artifacts-contract";
import { ScopedComputerWorkspace } from "./computer-workspace-scope";
import { publishComputerWorkspaceSnapshot } from "./computer-workspace-snapshot";
import { readRecordedArtifact } from "./deliverable-artifact-reader";
import {
	normalizePortablePath,
	normalizePortablePrefix,
} from "./portable-path";
import { isEarlierDailyLog } from "./memory-chat-scope";
import { identityValue } from "./facet-turn-context";
import type { ActiveTurnBinding } from "./runtime-state";
import {
	clampPositiveInt,
	type RuntimeRepositoryHost,
} from "./runtime-repository";
import {
	ARTIFACT_COMMIT_MESSAGE_MAX_CHARS,
	ARTIFACT_READ_MAX_CHARS,
	formatArtifactFileList,
	formatArtifactText,
	prepareArtifactWrite,
} from "./runtime-repository-artifact-format";

export { ARTIFACT_READ_MAX_CHARS };

/**
 * An earlier daily log may quote any of the tedi's chats. All of them are its
 * owner's when it was never shared; without an answer the logs stay closed.
 */
async function readsEarlierDailyLogs(
	host: RuntimeRepositoryHost,
): Promise<boolean> {
	try {
		const platform =
			host.activeTurnBinding?.platform ?? (await host.getPlatformClient());
		return (await platform?.getMemoryOwnership())?.alwaysPersonal === true;
	} catch {
		return false;
	}
}

export const runtimeRepositoryArtifacts = {
	async listArtifactFilesTool(
		this: RuntimeRepositoryHost,
		input: {
			prefix?: string;
			limit?: number;
		},
	): Promise<unknown> {
		await this.ensureIdentity();
		const tediId = identityValue(this.state.tediId);
		if (!tediId) return { ok: false, error: "Tedi identity is not resolved" };
		if (!this.env.ARTIFACTS || !this.env.CF_ACCOUNT_ID) {
			return { ok: false, error: "ARTIFACTS binding is not configured" };
		}
		const prefix = normalizePortablePrefix(input.prefix);
		if (prefix === null) {
			return { ok: false, error: "prefix must be a safe object path" };
		}
		const limit = clampPositiveInt(input.limit, 100, 500);
		const { listFilesFromExistingRepoWithStatus } =
			await import("./artifacts-git-read");
		const result = await listFilesFromExistingRepoWithStatus(
			this.env.ARTIFACTS,
			this.env.CF_ACCOUNT_ID,
			TEDIX_ARTIFACTS_NAMESPACE_PRODUCTION,
			tediId,
		);
		const files =
			result.files.some(isEarlierDailyLog) &&
			!(await readsEarlierDailyLogs(this))
				? result.files.filter((path) => !isEarlierDailyLog(path))
				: result.files;
		return {
			ok: result.repoFound && result.cloneOk && !result.error,
			repoFound: result.repoFound,
			cloneOk: result.cloneOk,
			error: result.error ?? null,
			namespace: TEDIX_ARTIFACTS_NAMESPACE_PRODUCTION,
			repoName: tediId,
			prefix,
			...formatArtifactFileList(files, prefix, limit),
		};
	},
	async readArtifactFileTool(
		this: RuntimeRepositoryHost,
		input: {
			path?: string;
			maxChars?: number;
			evaluationInstructions?: boolean;
		},
	): Promise<unknown> {
		await this.ensureIdentity();
		const tediId = identityValue(this.state.tediId);
		if (!tediId) return { ok: false, error: "Tedi identity is not resolved" };
		const maxChars = clampPositiveInt(
			input.maxChars,
			ARTIFACT_READ_MAX_CHARS,
			ARTIFACT_READ_MAX_CHARS,
		);
		if (input.evaluationInstructions) {
			if (input.path !== "AGENTS.md")
				throw new Error(
					"Evaluation instruction reads are restricted to AGENTS.md",
				);
			const instructions = await readEvaluationInstructions(this.env, tediId);
			return {
				ok: true,
				source: "effective_evaluation_instructions",
				tediId,
				path: "AGENTS.md",
				...instructions,
				...formatArtifactText(instructions.content, maxChars),
			};
		}
		// A run artifact the ledger recorded (`workstation_process/<id>/stdout.log`,
		// `deliverable/report.md`, or its artifact id) lives in R2, not in the git
		// repo; resolve it through the artifact index first and fall back to the
		// repo only when nothing was recorded under that name.
		if (typeof input.path === "string" && this.env.TEDI_STORAGE) {
			const recorded = await readRecordedArtifact(
				{
					bucket: this.env.TEDI_STORAGE,
					bucketName: this.env.TEDI_STORAGE_BUCKET_NAME,
					ensureIdentity: () => this.ensureIdentity(),
					getTediId: () => identityValue(this.state.tediId),
					// This tool cannot tell which of several running turns called it.
					forConversationId: "",
					getPlatformClient: async () =>
						this.activeTurnBinding?.platform ??
						(await this.getPlatformClient()),
				},
				{ ref: input.path, maxChars },
			);
			if (recorded) return recorded;
		}
		if (!this.env.ARTIFACTS || !this.env.CF_ACCOUNT_ID) {
			return { ok: false, error: "ARTIFACTS binding is not configured" };
		}
		const path = normalizePortablePath(input.path);
		if (!path) return { ok: false, error: "path must be a safe repo path" };
		const { readFileFromExistingRepo } = await import("./artifacts-git-read");
		const content =
			isEarlierDailyLog(path) && !(await readsEarlierDailyLogs(this))
				? null
				: await readFileFromExistingRepo(
						this.env.ARTIFACTS,
						this.env.CF_ACCOUNT_ID,
						TEDIX_ARTIFACTS_NAMESPACE_PRODUCTION,
						tediId,
						path,
					);
		if (content == null) {
			return {
				ok: false,
				error: "not_found",
				namespace: TEDIX_ARTIFACTS_NAMESPACE_PRODUCTION,
				repoName: tediId,
				path,
			};
		}
		return {
			ok: true,
			namespace: TEDIX_ARTIFACTS_NAMESPACE_PRODUCTION,
			repoName: tediId,
			path,
			...formatArtifactText(content, maxChars),
		};
	},
	/**
	 * Write one UTF-8 text file to the canonical Cloudflare Artifacts repo —
	 * the durable, tenant-owned small-state store for skill workflows and
	 * other automation. Not
	 * a scratch workspace or a shell; git-diffable, git-history-tracked.
	 *
	 * Serialized on {@link dailyLogWriteLock} — the same lock the daily-log
	 * flush uses — so this can never race a concurrent push to the same repo
	 * into a non-fast-forward failure. Reuses {@link commitDailyLogs} directly
	 * (already generic: "write these bytes at these paths, commit, push" —
	 * see its own doc comment in artifacts-git.ts), not a new git primitive.
	 */
	async writeArtifactFileTool(
		this: RuntimeRepositoryHost,
		input: {
			path?: string;
			content?: string;
			message?: string;
		},
		runId: string | null | undefined,
	): Promise<unknown> {
		await this.assertChatTurnActive(runId);
		await this.ensureIdentity();
		const tediId = identityValue(this.state.tediId);
		const slug = identityValue(this.state.slug);
		if (!tediId) return { ok: false, error: "Tedi identity is not resolved" };
		if (!this.env.ARTIFACTS || !this.env.CF_ACCOUNT_ID) {
			return { ok: false, error: "ARTIFACTS binding is not configured" };
		}
		const write = prepareArtifactWrite(input);
		if (!write.ok) return write;
		const { path, content, bytes, message } = write;

		const run = async () => {
			const { commitDailyLogs } = await import("./artifacts-git");
			return commitDailyLogs({
				assertReady: () => this.assertChatTurnActive(runId),
				artifacts: this.env.ARTIFACTS,
				accountId: this.env.CF_ACCOUNT_ID,
				namespace: TEDIX_ARTIFACTS_NAMESPACE_PRODUCTION,
				tediId,
				slug: slug || tediId,
				files: [{ path, content }],
				message,
			});
		};
		const next = this.dailyLogWriteLock.then(run, run);
		this.dailyLogWriteLock = next.then(
			() => undefined,
			() => undefined,
		);
		try {
			const { commitOid } = await next;
			return {
				ok: true,
				namespace: TEDIX_ARTIFACTS_NAMESPACE_PRODUCTION,
				repoName: tediId,
				path,
				commitOid,
				bytes,
			};
		} catch (err) {
			return {
				ok: false,
				error: err instanceof Error ? err.message : String(err),
				namespace: TEDIX_ARTIFACTS_NAMESPACE_PRODUCTION,
				repoName: tediId,
				path,
			};
		}
	},
	/**
	 * Publish the captured workspace into its own prefix in canonical Artifacts.
	 * Deletions are honored: a path removed from the workspace disappears
	 * from the snapshot subtree on the next commit (prefix-replacing
	 * semantics — daily logs/MEMORY.md outside the prefix are untouched).
	 * `repo/` (cloned third-party repos) and `.r2/` (read-only identity
	 * mount) are structurally excluded. Serialized on the same write mutex
	 * as daily-log flushes — one repo, one writer.
	 */
	async workspaceSnapshotTool(
		this: RuntimeRepositoryHost,
		input: {
			message?: string;
		},
		computer: ScopedComputerWorkspace,
		runId: string | null | undefined,
	): Promise<unknown> {
		await this.assertChatTurnActive(runId);
		await this.ensureIdentity();
		const tediId = identityValue(this.state.tediId);
		const slug = identityValue(this.state.slug);
		if (!tediId) return { ok: false, error: "Tedi identity is not resolved" };
		if (!this.env.ARTIFACTS || !this.env.CF_ACCOUNT_ID) {
			return { ok: false, error: "ARTIFACTS binding is not configured" };
		}
		return publishComputerWorkspaceSnapshot({
			computer,
			message: input.message,
			commit: (snapshot) => {
				const run = async () => {
					const { commitPrefixSnapshot } = await import("./artifacts-git");
					return commitPrefixSnapshot({
						assertReady: () => this.assertChatTurnActive(runId),
						...snapshot,
						artifacts: this.env.ARTIFACTS,
						accountId: this.env.CF_ACCOUNT_ID,
						namespace: TEDIX_ARTIFACTS_NAMESPACE_PRODUCTION,
						tediId,
						slug: slug || tediId,
					});
				};
				const next = this.dailyLogWriteLock.then(run, run);
				this.dailyLogWriteLock = next.then(
					() => undefined,
					() => undefined,
				);
				return next;
			},
		});
	},
	artifactRepoAiTools(
		this: RuntimeRepositoryHost,
		computer: ScopedComputerWorkspace,
		runId: string | null | undefined,
	): ToolSet {
		return {
			artifact_list_files: tool({
				description:
					"List files in your canonical Cloudflare Artifacts repo. Use this to inspect durable operating files, skills, memory files, and daily logs. This is not the scratch workspace and not a shell.",
				inputSchema: z.object({
					prefix: z
						.string()
						.optional()
						.describe(
							"Optional repo path prefix, e.g. memory/ or workspace/daily/.",
						),
					limit: z.number().int().positive().max(500).optional(),
				}),
				execute: async (input) => this.listArtifactFilesTool(input),
			}),
			artifact_read_file: tool({
				description:
					"Read one UTF-8 text file from your canonical Cloudflare Artifacts repo, for example SOUL.md, AGENTS.md, TOOLS.md, or memory/MEMORY.md. Also resolves a run artifact recorded in the ledger by its name (workstation_process/<id>/stdout.log, deliverable/<file>) or artifact id, reading its stored body.",
				inputSchema: z.object({
					path: z.string().min(1),
					evaluationInstructions: z.boolean().optional(),
					maxChars: z
						.number()
						.int()
						.positive()
						.max(ARTIFACT_READ_MAX_CHARS)
						.optional(),
				}),
				execute: async (input) => this.readArtifactFileTool(input),
			}),
			artifact_write_file: tool({
				description:
					"Write one UTF-8 text file to your canonical Cloudflare Artifacts repo. Use this for durable small state that should survive between turns/runs and be git-diffable — e.g. skill-workflow ingestion data, config, or cursors. Not a scratch workspace and not a shell.",
				inputSchema: z.object({
					path: z.string().min(1),
					// Characters bound bytes from below; the handler checks UTF-8 bytes.
					content: z.string().max(ARTIFACT_WRITE_MAX_BYTES),
					message: z
						.string()
						.max(ARTIFACT_COMMIT_MESSAGE_MAX_CHARS)
						.optional()
						.describe("Optional commit message subject."),
				}),
				execute: async (input) => this.writeArtifactFileTool(input, runId),
			}),
			workspace_snapshot: tool({
				description:
					"Commit a versioned snapshot of your scratch workspace to your canonical Cloudflare Artifacts repo under the workspace/ prefix (git history = restore points). " +
					"Deletions are honored; repo/ clones and the .r2/ mount are excluded. " +
					"Use the exact prefix returned by this snapshot with artifact_list_files; restore individual files with artifact_read_file and workspace write.",
				inputSchema: z.object({
					message: z
						.string()
						.max(200)
						.optional()
						.describe("Optional commit message subject."),
				}),
				execute: async (input) =>
					this.workspaceSnapshotTool(input, computer, runId),
			}),
		};
	},
	async recordArtifactTool(
		this: RuntimeRepositoryHost,
		input: {
			name?: string;
			content?: string;
			mimeType?: string;
			kind?: string;
			description?: string;
		},
		turnCtx: ActiveTurnBinding | null,
	): Promise<unknown> {
		if (!turnCtx)
			return { ok: false, error: "artifact_turn_context_unavailable" };
		await this.ensureIdentity();
		const tediId = identityValue(this.state.tediId);
		if (!tediId) return { ok: false, error: "Tedi identity is not resolved" };
		if (typeof input.name !== "string" || !input.name.trim()) {
			return { ok: false, error: "name is required" };
		}
		if (typeof input.content !== "string" || !input.content) {
			return { ok: false, error: "content is required" };
		}
		return recordDeliverableArtifact({
			platform: turnCtx.platform,
			tediId,
			conversationId: turnCtx.conversationId,
			runId: turnCtx.runId,
			name: input.name,
			content: input.content,
			mimeType: typeof input.mimeType === "string" ? input.mimeType : undefined,
			kind: typeof input.kind === "string" ? input.kind : undefined,
			description:
				typeof input.description === "string" ? input.description : undefined,
		});
	},
};
