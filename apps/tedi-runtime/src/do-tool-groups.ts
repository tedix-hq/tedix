import { AgentTediDOTurns } from "./do-turns";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { createDbSession } from "@tedix/db/client";
import { withOrganizationStorageWrite } from "@tedix/db/queries/deletion-inventory";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { createObjectStoreTools } from "./object-store-tools";
import { createR2SqlTools } from "./r2-sql-tools";
import { identityValue } from "./facet-turn-context";
import { type ActiveTurnBinding } from "./runtime-state";
import { runtimeToolAuthority } from "./runtime-tool-authority";
import { createSkillReadTool } from "./skill-read";
import {
	auditMemoryGraph,
	type BrainAuditInput,
} from "@tedix/db/queries/memory-audit";
import { tool, type ToolSet } from "ai";
import { agentMemoryProfileName } from "@tedix/api-contract/utils/agent-memory";
import {
	computerRepositoryReader,
	computerRepositoryGitReader,
} from "./computer-repository-readers";
import { createComputerRepoTools } from "./computer-repo-tools";
import type {
	ComputerWorkspaceScope,
	ScopedComputerWorkspace,
} from "./computer-workspace-scope";
import { CRON_TOOL_DESCRIPTION, cronToolInput } from "./cron-tool-input";
import { type WorkstationTurnContext } from "./workstation-turn-context";

const DEFAULT_R2_SQL_TABLE = "default.mcp_tool_calls";

type OptionalPrimitiveEnv = {
	R2_SQL_TABLE?: string;
	R2_SQL_WAREHOUSE?: string;
	CF_R2_SQL_TOKEN?: string;
};

/** Tool assembly on the parent Durable Object. */
export abstract class AgentTediDOToolGroups extends AgentTediDOTurns {
	protected abstract computerWorkspace(
		scope: ComputerWorkspaceScope,
	): ScopedComputerWorkspace;

	/**
	 * In-session `cron` AI tool, so the tedi can manage its OWN schedules from
	 * chat ("remind me
	 * in an hour", "check the inbox every morning"). Wraps the same
	 * {@link cronTool} dispatcher the external /mcp surface uses (one
	 * implementation, two surfaces). Without this, the chat model only sees
	 * aggregated PLATFORM cron tools via Code Mode instead of this tedi's own
	 * scheduler state.
	 */
	private cronAiTool(boundSessionKey?: string): ToolSet {
		return {
			cron: tool({
				description: CRON_TOOL_DESCRIPTION,
				inputSchema: cronToolInput,
				execute: async (input) => this.cronTool(input, boundSessionKey),
			}),
		};
	}

	private skillReadTool(binding: ActiveTurnBinding | null): ToolSet {
		return {
			read_skill: createSkillReadTool(
				() => binding?.platform ?? this.getPlatformClient(),
			),
		};
	}

	private workspaceAiTools(
		scope: ComputerWorkspaceScope,
		turnContext: WorkstationTurnContext | null,
	): ToolSet {
		const computer = this.computerWorkspace(scope);
		return {
			...computer.tools(),
			...createComputerRepoTools({
				load: (input) => this.repoLoadTool(input, computer),
				clone: (input) => this.repoCloneTool(input, computer),
				git: (input) => this.gitCliTool(input, computer),
				commit: (input) =>
					this.repoCommitProposeTool(input, {
						turnContext,
						scope,
						readRepoGit: computerRepositoryGitReader(
							(argv) => computer.git.cli({ argv, cwd: "repo" }),
							this.computerEnvironment(scope, null),
						),
						workspace: {
							readFile: computerRepositoryReader(
								computer.workspace,
								this.computerEnvironment(scope, null),
							),
						},
					}),
			}),
			...this.artifactRepoAiTools(computer, turnContext?.runId),
		};
	}

	private objectStoreAiTools(binding: ActiveTurnBinding | null): ToolSet {
		return createObjectStoreTools({
			withWrite: (write) => {
				const orgId = identityValue(this.state.orgId);
				if (!orgId) throw new Error("Organization identity is not resolved");
				return withOrganizationStorageWrite(
					createDbSession(this.env.DB, null, "first-primary").db,
					orgId,
					"r2",
					write,
				);
			},
			bucket: this.env.TEDI_STORAGE,
			bucketName: this.env.TEDI_STORAGE_BUCKET_NAME,
			ensureIdentity: () => this.ensureIdentity(),
			getTediId: () => identityValue(this.state.tediId),
			getSlug: () => this.state.slug,
			getPlatformClient: async () =>
				binding?.platform ?? (await this.getPlatformClient()),
			recordArtifact: (input) => this.recordArtifactTool(input, binding),
		});
	}

	private async brainAuditTool(input: BrainAuditInput): Promise<unknown> {
		try {
			await this.ensureIdentity();
			const organizationId = identityValue(this.state.orgId);
			const tediId = identityValue(this.state.tediId);
			if (!organizationId || !tediId) {
				return { ok: false, error: "identity_not_resolved" };
			}
			const { withCoreStore, coreQueryDb } =
				await import("@tedix/db/core-store/scope");
			return await withCoreStore(this.env, () =>
				auditMemoryGraph(
					{ db: coreQueryDb(this.env), organizationId, tediId },
					input,
				),
			);
		} catch (err) {
			console.warn("[brain_audit] unexpected error", {
				exception: exceptionTopology(err),
			});
			return { ok: false, error: "brain_audit_failed" };
		}
	}

	async repairCodemodeExecuteApproval(
		input: Parameters<
			typeof runtimeToolAuthority.repairCodemodeExecuteApproval
		>[0],
	): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeToolAuthority.repairCodemodeExecuteApproval.call(
					this.toolAuthorityHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	private async agentMemoryProfile(): Promise<AgentMemoryProfile | null> {
		await this.ensureIdentity();
		const orgId = identityValue(this.state.orgId);
		const tediId = identityValue(this.state.tediId);
		if (!orgId || !tediId || !this.env.AGENT_MEMORY) return null;
		return this.env.AGENT_MEMORY.getProfile(
			agentMemoryProfileName(orgId, tediId),
		);
	}

	private r2SqlEnv() {
		const env = this.env as OptionalPrimitiveEnv;
		return {
			accountId: this.env.CF_ACCOUNT_ID,
			table: env.R2_SQL_TABLE || DEFAULT_R2_SQL_TABLE,
			token: env.CF_R2_SQL_TOKEN,
			warehouse: env.R2_SQL_WAREHOUSE,
		};
	}

	private r2SqlAiTool(): ToolSet {
		return createR2SqlTools({
			getConfig: () => this.r2SqlEnv(),
			getOrgId: () => identityValue(this.state.orgId),
		});
	}

	getTools(
		scope: ComputerWorkspaceScope | null = null,
		binding: ActiveTurnBinding | null = null,
	): ToolSet {
		return runtimeToolAuthority.getTools.call(
			this.toolAuthorityHost(),
			scope,
			binding,
		);
	}
}
