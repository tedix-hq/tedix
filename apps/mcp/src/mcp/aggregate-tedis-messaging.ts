import { MESSAGES_SEND_SCHEMA } from "./aggregate-tedis-collaboration-schemas";
import { MUTATING, type TediToolSpec } from "./aggregate-tedis-shared";

export const MESSAGING_TOOLS: TediToolSpec[] = [
	{
		name: "run_tedi_turn",
		remoteName: "run_tedi_turn",
		// `run_tedi_turn` is registered directly on the outer per-tedi MCP server.
		// Its durable turn must not be nested inside stateless Code Mode: that
		// duplicates the tool catalog and WorkerLoader executor for the lifetime of
		// the turn and has caused production do memory resets across every role.
		directMcpTool: true,
		description:
			"Start a durable tedi turn with a message or voice attachment. Returns a task or pending run receipt; use read_messages for its reply and reuse client_request_id on retries.",
		inputSchema: MESSAGES_SEND_SCHEMA,
		annotations: MUTATING,
	},
	{
		name: "manage_cron_jobs",
		remoteName: "cron",
		description:
			"Manage this tedi's cron jobs through the Agent runtime durable scheduler.",
		inputSchema: {
			type: "object",
			properties: {
				action: { type: "string" },
				includeDisabled: { type: "boolean" },
				job: { type: "object", additionalProperties: true },
				jobId: { type: "string" },
				id: { type: "string" },
			},
			required: ["action"],
			additionalProperties: false,
		},
		annotations: MUTATING,
	},
];
