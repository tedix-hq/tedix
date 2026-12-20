import { ARTIFACT_WRITE_MAX_BYTES } from "./artifacts-contract";
import type { createMcpServer } from "@tedix/mcp-shared/server";
import * as z from "zod";
import type { AgentMcpTools } from "./mcp-mount";
import { jsonToolResult } from "./platform-tool-result";

export function registerWorkspaceTools(
	server: ReturnType<typeof createMcpServer>,
	tools: AgentMcpTools,
): void {
	if (tools.repoCommit) {
		const repoCommit = tools.repoCommit;
		server.registerTool(
			"repo_commit",
			{
				title: "repo_commit",
				description:
					"Propose committing durable repo/ workspace edits through the approval-gated GitHub API path. Returns an approval/execution id; it does not directly push from the MCP call.",
				inputSchema: {
					baseRef: z.string().optional(),
					branch: z.string().min(1),
					deletePaths: z.array(z.string().min(1)).optional(),
					message: z.string().min(1),
					openPr: z.boolean().optional(),
					paths: z
						.array(z.string().min(1))
						.min(1)
						.describe(
							"Workspace repo/ paths or repo-relative paths to include.",
						),
					prBase: z.string().optional(),
				},
				annotations: { readOnlyHint: false },
			},
			async (input) => jsonToolResult(await repoCommit(input)),
		);
	}

	if (tools.repoCommitDrain) {
		const repoCommitDrain = tools.repoCommitDrain;
		server.registerTool(
			"repo_commit_drain",
			{
				title: "repo_commit_drain",
				description:
					"Drain approved/rejected repo_commit approvals and report the DO-local execution ledger status. Use after approving a repo_commit to get commit SHA, PR URL, or execution error.",
				inputSchema: {
					approvalRequestId: z.string().optional(),
					executionLedgerId: z.string().optional(),
				},
				annotations: { readOnlyHint: false },
			},
			async (input) => jsonToolResult(await repoCommitDrain(input)),
		);
	}

	if (tools.repoCommitStatus) {
		const repoCommitStatus = tools.repoCommitStatus;
		server.registerTool(
			"repo_commit_status",
			{
				title: "repo_commit_status",
				description:
					"Read sanitized DO-local repo_commit execution status without draining or executing it. Use after approval to prove whether the approval-triggered drain already committed, failed, or stayed pending.",
				inputSchema: {
					approvalRequestId: z.string().optional(),
					executionLedgerId: z.string().optional(),
				},
				annotations: { readOnlyHint: true },
			},
			async (input) => jsonToolResult(await repoCommitStatus(input)),
		);
	}

	if (tools.listArtifactFiles) {
		const listArtifactFiles = tools.listArtifactFiles;
		server.registerTool(
			"artifact_list_files",
			{
				title: "artifact_list_files",
				description:
					"List files in this tedi's canonical Cloudflare Artifacts repo. Use to inspect durable operating files, skills, memory files, daily logs, and skill-workflow small state. Not the scratch workspace and not a shell.",
				inputSchema: {
					prefix: z
						.string()
						.optional()
						.describe(
							"Optional repo path prefix, e.g. memory/ or workspace/daily/.",
						),
					limit: z.number().int().positive().max(500).optional(),
				},
				annotations: { readOnlyHint: true },
			},
			async (input) => jsonToolResult(await listArtifactFiles(input)),
		);
	}

	if (tools.readArtifactFile) {
		const readArtifactFile = tools.readArtifactFile;
		server.registerTool(
			"artifact_read_file",
			{
				title: "artifact_read_file",
				description:
					"Read one UTF-8 text file from this tedi's canonical Cloudflare Artifacts repo, for example SOUL.md, AGENTS.md, or a skill-workflow's durable state file. A path that names a ledger-recorded run artifact (workstation_process/<id>/stdout.log, deliverable/<file>) or an artifact id reads that artifact's stored body instead.",
				inputSchema: {
					path: z.string().min(1),
					maxChars: z.number().int().positive().optional(),
					evaluationInstructions: z.boolean().optional(),
				},
				annotations: { readOnlyHint: true },
			},
			async (input) => jsonToolResult(await readArtifactFile(input)),
		);
	}

	if (tools.writeArtifactFile) {
		const writeArtifactFile = tools.writeArtifactFile;
		server.registerTool(
			"artifact_write_file",
			{
				title: "artifact_write_file",
				description:
					"Write one UTF-8 text file to this tedi's canonical Cloudflare Artifacts repo (git-committed and pushed). Use for durable small state that should survive between skill-workflow runs — e.g. ingestion data, config, or cursors — not a scratch workspace and not a shell.",
				inputSchema: {
					path: z.string().min(1),
					content: z.string().max(ARTIFACT_WRITE_MAX_BYTES),
					message: z
						.string()
						.max(200)
						.optional()
						.describe("Optional commit message subject."),
				},
				annotations: { readOnlyHint: false },
			},
			async (input) => jsonToolResult(await writeArtifactFile(input)),
		);
	}

	for (const [name, definition] of Object.entries(tools.computerTools ?? {})) {
		if (
			![
				"repo_load",
				"clone_repo",
				"run_git",
				"open_computer",
				"close_computer",
				"read_execution",
				"cancel_execution",
				"read",
				"write",
				"edit",
				"delete",
				"ls",
				"find",
				"grep",
				"code_search",
				"exec",
			].includes(name) ||
			definition.type === "provider" ||
			!definition.execute
		)
			continue;
		const execute = definition.execute;
		server.registerTool(
			name,
			{
				description:
					typeof definition.description === "string"
						? definition.description
						: undefined,
				inputSchema: (definition.inputSchema as z.ZodObject).shape,
				annotations: {
					readOnlyHint: [
						"read",
						"ls",
						"find",
						"grep",
						"code_search",
						"read_execution",
					].includes(name),
				},
			},
			async (input) =>
				jsonToolResult(
					await execute(
						(definition.inputSchema as z.ZodObject).parse(input) as never,
						{
							toolCallId: crypto.randomUUID(),
							messages: [],
							context: undefined,
						},
					),
				),
		);
	}
}
