import { nativeDirectTediTaskResult } from "./mcp-task-result";
import { TurnExecutionRestrictionSchema } from "@tedix/api-contract/schemas/turn-execution-restriction";
import { EvaluationRequestSchema } from "@tedix/api-contract/schemas/evaluation-context";
import type { createMcpServer } from "@tedix/mcp-shared/server";
import * as z from "zod";
import type { AgentMcpTools } from "./mcp-mount";
import { jsonToolResult } from "./platform-tool-result";

export function registerTediTools(
	server: ReturnType<typeof createMcpServer>,
	tools: AgentMcpTools,
	traceId?: string,
): void {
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
}
