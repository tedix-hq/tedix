import { CRON_TOOL_DESCRIPTION, cronToolFields } from "./cron-tool-input";
import { nativeDirectTediTaskResult } from "./mcp-task-result";
import { TurnExecutionRestrictionSchema } from "@tedix/api-contract/schemas/turn-execution-restriction";
import { EvaluationRequestSchema } from "@tedix/api-contract/schemas/evaluation-context";
import type { createMcpServer } from "@tedix/mcp-shared/server";
import * as z from "zod";
import { ARTIFACT_WRITE_MAX_BYTES } from "./artifacts-contract";
import type { AgentMcpTools } from "./mcp-mount";

export function registerPlatformTools(
	server: ReturnType<typeof createMcpServer>,
	tools: AgentMcpTools,
	traceId?: string,
): void {
	if (tools.runDurableCode) {
		server.registerTool(
			"run_durable_code",
			{
				title: "run_durable_code",
				description: [
					"Run generated JavaScript on this tedi's durable Code Mode runtime.",
					"Use for multi-call programs, side effects, or work that may pause for approval. The execution log survives Durable Object hibernation and deploys.",
					"Use the gateway `code` tool for bounded read-only batches, a direct tool for one known call, and a Workflow for known long-running orchestration.",
				].join(" "),
				inputSchema: {
					code: z.string().min(1).max(1_000_000),
				},
				annotations: { readOnlyHint: false },
			},
			async ({ code }) => jsonToolResult(await tools.runDurableCode!({ code })),
		);
	}

	if (tools.searchDurableCode) {
		server.registerTool(
			"search_durable_code",
			{
				title: "search_durable_code",
				description:
					"Search this tedi's durable Code Mode connector methods and saved snippets. Results identify methods that require approval.",
				inputSchema: { query: z.string().min(1).max(500) },
				annotations: { readOnlyHint: false },
			},
			async ({ query }) =>
				jsonToolResult(await tools.searchDurableCode!({ query })),
		);
	}

	if (tools.describeDurableCode) {
		server.registerTool(
			"describe_durable_code",
			{
				title: "describe_durable_code",
				description:
					"Get TypeScript documentation for one durable Code Mode connector method or saved snippet.",
				inputSchema: { target: z.string().min(1).max(500) },
				annotations: { readOnlyHint: true },
			},
			async ({ target }) =>
				jsonToolResult(await tools.describeDurableCode!({ target })),
		);
	}

	if (tools.getCodeExecution) {
		server.registerTool(
			"get_code_execution",
			{
				title: "get_code_execution",
				description: "Read one durable Code Mode execution and its replay log.",
				inputSchema: { execution_id: z.string().min(1) },
				annotations: { readOnlyHint: true },
			},
			async ({ execution_id }) =>
				jsonToolResult(await tools.getCodeExecution!({ execution_id })),
		);
	}

	if (tools.listCodeExecutions) {
		server.registerTool(
			"list_code_executions",
			{
				title: "list_code_executions",
				description: "List this tedi's durable Code Mode execution history.",
				inputSchema: { limit: z.number().int().positive().max(100).optional() },
				annotations: { readOnlyHint: true },
			},
			async ({ limit }) =>
				jsonToolResult(await tools.listCodeExecutions!({ limit })),
		);
	}

	if (tools.approveCodeExecution) {
		server.registerTool(
			"approve_code_execution",
			{
				title: "approve_code_execution",
				description:
					"Approve the next pending connector action and resume the durable program by deterministic replay.",
				inputSchema: { execution_id: z.string().min(1) },
				annotations: { readOnlyHint: false },
			},
			async ({ execution_id }) =>
				jsonToolResult(await tools.approveCodeExecution!({ execution_id })),
		);
	}

	if (tools.rejectCodeExecution) {
		server.registerTool(
			"reject_code_execution",
			{
				title: "reject_code_execution",
				description:
					"Reject one pending connector action and end the execution.",
				inputSchema: {
					execution_id: z.string().min(1),
					seq: z.number().int().min(0),
				},
				annotations: { readOnlyHint: false },
			},
			async ({ execution_id, seq }) =>
				jsonToolResult(await tools.rejectCodeExecution!({ execution_id, seq })),
		);
	}

	if (tools.rollbackCodeExecution) {
		server.registerTool(
			"rollback_code_execution",
			{
				title: "rollback_code_execution",
				description:
					"Run available connector compensations in reverse order. Calls without a registered compensation cannot be undone.",
				inputSchema: { execution_id: z.string().min(1) },
				annotations: { readOnlyHint: false },
			},
			async ({ execution_id }) =>
				jsonToolResult(await tools.rollbackCodeExecution!({ execution_id })),
		);
	}

	if (tools.recoverCodeExecution) {
		server.registerTool(
			"recover_code_execution",
			{
				title: "recover_code_execution",
				description:
					"Record a stale interrupted execution as completion unconfirmed. Preserves effects and history; never repeats actions.",
				inputSchema: { execution_id: z.string().min(1).max(256) },
				annotations: { readOnlyHint: false },
			},
			async (args) => jsonToolResult(await tools.recoverCodeExecution!(args)),
		);
	}

	if (tools.brainAudit) {
		const brainAudit = tools.brainAudit;
		server.registerTool(
			"audit_memory_graph",
			{
				title: "audit_memory_graph",
				description:
					"Read-only audit of this tedi's durable memory facts. Use this for exact brain quality/provenance checks: pending facts without topic keys, producer/source-session counts, review status, priorities, and recent fact samples. It does not create, update, promote, or delete memory.",
				inputSchema: {
					scope: z
						.enum(["self", "org", "visible", "all"])
						.optional()
						.describe(
							"self=this tedi's facts; org=org/shared facts; visible=self+org/shared; all=all org facts. Defaults to self.",
						),
					topic_key_state: z
						.enum(["any", "missing", "present"])
						.optional()
						.describe("Filter by topic_key presence. Defaults to any."),
					review_status: z
						.string()
						.optional()
						.describe("Exact review_status filter, or omit for all."),
					priority: z
						.string()
						.optional()
						.describe("Exact priority filter, or omit for all."),
					use_policy: z
						.string()
						.optional()
						.describe("Exact use_policy filter, or omit for all."),
					fact_type: z
						.string()
						.optional()
						.describe("Exact fact_type filter, or omit for all."),
					status: z
						.string()
						.optional()
						.describe("Exact lifecycle status filter, or omit for all."),
					source_session_id: z
						.string()
						.optional()
						.describe("Exact source_session_id filter."),
					source_prefix: z
						.string()
						.optional()
						.describe("Source URI prefix filter."),
					producer: z
						.string()
						.optional()
						.describe("Exact metadata.producer filter."),
					search: z
						.string()
						.optional()
						.describe("Simple substring search over content and summary."),
					include_archived: z
						.boolean()
						.optional()
						.describe("Include archived facts. Defaults to false."),
					limit: z.number().int().positive().max(100).optional(),
					offset: z.number().int().min(0).optional(),
					order_by: z.enum(["created_desc", "updated_desc"]).optional(),
				},
				annotations: { readOnlyHint: true },
			},
			async (input) => jsonToolResult(await brainAudit(input)),
		);
	}

	server.registerTool(
		"conversations_list",
		{
			title: "conversations_list",
			description: "List tedi conversations.",
			inputSchema: { limit: z.number().int().positive().max(100).optional() },
			// Declared output contract — the tool already returns this
			// via structuredContent; the schema lets clients validate it.
			outputSchema: {
				conversations: z.array(z.record(z.string(), z.unknown())),
			},
			annotations: { readOnlyHint: true },
		},
		async (input) => jsonToolResult(await tools.conversationsList(input)),
	);

	server.registerTool(
		"conversation_get",
		{
			title: "conversation_get",
			description: "Get one tedi conversation by session key.",
			inputSchema: { session_key: z.string().min(1) },
			annotations: { readOnlyHint: true },
		},
		async (input) => jsonToolResult(await tools.conversationGet(input)),
	);

	server.registerTool(
		"messages_read",
		{
			title: "messages_read",
			description: "Read recent tedi messages.",
			inputSchema: {
				session_key: z.string().min(1),
				limit: z.number().int().positive().max(100).optional(),
			},
			annotations: { readOnlyHint: true },
		},
		async (input) => jsonToolResult(await tools.messagesRead(input)),
	);

	server.registerTool(
		"run_tedi_turn",
		{
			title: "run_tedi_turn",
			description:
				"Start a durable tedi turn. Returns a task or a pending receipt with run_id; read messages_read for the reply. Reuse client_request_id when retrying the same turn.",
			inputSchema: {
				session_key: z.string().min(1),
				// `text` may be empty when `attachments` carry the content (a Tedix OS
				// voice-only note has no typed text — the audio transcript becomes
				// the turn). The DO still rejects a turn that resolves to NO content.
				text: z.string().default(""),
				// Stable client-generated id used as the turn's runId turnKey. A
				// redelivery with the same id dedups to the same runId. Required —
				// the sender must mint a stable id (no server wall-clock fallback).
				client_request_id: z.string().min(1),
				evaluation: EvaluationRequestSchema.optional(),
				executionRestriction: TurnExecutionRestrictionSchema.optional(),
				attachments: z
					.array(
						z.object({
							content: z.string().min(1),
							fileName: z.string(),
							mimeType: z.string(),
							type: z.enum(["audio", "file", "image"]),
						}),
					)
					.max(8)
					.optional(),
			},
			annotations: { readOnlyHint: false },
		},
		async (input, ctx) => {
			const result = await tools.messagesSend({ ...input, trace_id: traceId });
			// Durable turn → emit the protocol-native 2026-07-28 task envelope
			// directly (pollable via the mounted taskHandlers) for callers that
			// declared the tasks extension; otherwise the plain result.
			const task = nativeDirectTediTaskResult(result, ctx?.mcpReq?._meta);
			if (task) return task as unknown as ReturnType<typeof jsonToolResult>;
			return jsonToolResult(result);
		},
	);

	if (tools.sendTediMessage) {
		const sendTediMessage = tools.sendTediMessage;
		server.registerTool(
			"send_tedi_message",
			{
				title: "send_tedi_message",
				description:
					"Send a message to another tedi in YOUR organization and wait for its reply. Address the peer by its slug or id via `target`. The peer runs your message through its own loop (its session, ledger, brain, and tools) and returns a reply. Use a STABLE `client_request_id` for idempotent delivery. Do not loop: avoid auto-replying to a peer message with another mesh send.",
				inputSchema: {
					target: z
						.string()
						.min(1)
						.describe("Peer tedi slug or id (must be in your organization)."),
					text: z
						.string()
						.min(1)
						.max(20_000)
						.describe("Message to deliver to the peer."),
					session_key: z
						.string()
						.min(1)
						.optional()
						.describe("Peer session key; defaults to the peer's main session."),
					client_request_id: z
						.string()
						.min(1)
						.describe(
							"Stable id for idempotent delivery (no server fallback).",
						),
				},
				annotations: { readOnlyHint: false },
			},
			async (input) => jsonToolResult(await sendTediMessage(input)),
		);
	}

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

	if (tools.readResource) {
		const readResource = tools.readResource;
		server.registerTool(
			"mcp_read_resource",
			{
				title: "mcp_read_resource",
				description:
					"Read any assigned MCP resource by server ID and URI. Use this to load skill:// resources for full instructions, follow cross-references inside a skill, or read templates (substitute {placeholders} first).",
				inputSchema: {
					server: z.string().min(1),
					uri: z.string().min(1),
				},
				annotations: { readOnlyHint: true },
			},
			async (input) => jsonToolResult(await readResource(input)),
		);
	}

	if (tools.readDirectory) {
		const readDirectory = tools.readDirectory;
		server.registerTool(
			"mcp_directory_read",
			{
				title: "mcp_directory_read",
				description:
					"Read direct children of an assigned MCP directory resource by server ID and URI. Use this for skill:// directories when a server advertises directoryRead.",
				inputSchema: {
					server: z.string().min(1),
					uri: z.string().min(1),
					cursor: z.string().optional(),
				},
				annotations: { readOnlyHint: true },
			},
			async (input) => jsonToolResult(await readDirectory(input)),
		);
	}

	const cron = tools.cron;
	if (cron) {
		server.registerTool(
			"cron",
			{
				title: "cron",
				description: CRON_TOOL_DESCRIPTION,
				inputSchema: cronToolFields,
			},
			async (input) => jsonToolResult(await cron(input)),
		);
	}
}

function jsonToolResult(value: unknown) {
	return {
		content: [{ type: "text" as const, text: JSON.stringify(value) }],
		structuredContent: value,
	};
}
