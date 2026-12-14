import type { CronToolInput } from "./cron-tool-input";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import type { ToolSet } from "ai";
/**
 * MCP endpoint mount for the tedi DO.
 *
 * Builds the tedi MCP surface and serves it via `mountMcp()` from
 * @tedix/mcp-shared. Surface = chat/session tools plus a Code Mode `code`
 * tool that mirrors the direct per-tedi `/mcp` surface.
 *
 * Code Mode is provided by `@tedix/tedi-codemode-core`. When the LOADER
 * binding is present we register the platform tools on an inner McpServer and
 * wrap them into the outer
 * `code` tool (with `codemode.__tools()` / `codemode.__doc({ name })`
 * discovery). The platform tools are also registered directly on the outer
 * server, so MCP clients can call deterministic body tools without nesting
 * through Code Mode.
 *
 * Auth is enforced at the Worker edge (apps/tedi-runtime/src/index.ts) via
 * `createMcpAuthMiddleware` from @tedix/mcp-shared/auth before the request
 * reaches the DO. This handler can assume the caller is authenticated and
 * scoped to the resolved tedi.
 */

import { registerTediArtifactResources } from "./tedi-artifact-resources";
import {
	buildTediCompletionHandler,
	registerTediPrompts,
} from "./tedi-prompts";
import {
	enforceToolAuthorization,
	rejectUnauthorizedToolCall,
	requestTraceId,
} from "./mcp-tool-authorization";
import { registerPlatformTools } from "./platform-tools";
import { createMcpServer } from "@tedix/mcp-shared/server";
import type { McpTaskHandlers } from "@tedix/mcp-shared/tasks";
import { mountMcp } from "@tedix/mcp-shared/transport";
import { enforceSupportedMcpProtocol } from "@tedix/mcp-shared/transport-protocol";
import { registerCodeModeTools } from "@tedix/tedi-codemode-core/register-codemode-tools";
import type { CodeModeExtras } from "@tedix/tedi-codemode-core/types";
import { shouldHydrateCodeModeForMcpRequest } from "./mcp-code-mode-hydration";
import {
	decodeTediMcpCaller,
	skillWorkflowRunId,
	type TediMcpCaller,
} from "./mcp-authorization";

const CODE_MODE_TIMEOUT_MS = 300_000;

export interface AgentMcpTools {
	computerTools?: ToolSet;
	recordMcpAuditEvent?: (event: TediMcpAuditEvent) => Promise<void>;
	/** Direct per-tedi projection of durable runtime runs as MCP Tasks. */
	taskHandlers?: McpTaskHandlers;
	/** Start generated code on this tedi's durable Code Mode facet. */
	runDurableCode?: (input: { code: string }) => Promise<unknown>;
	/** Search durable Code Mode connector methods and saved snippets. */
	searchDurableCode?: (input: { query: string }) => Promise<unknown>;
	/** Describe one durable Code Mode connector method or saved snippet. */
	describeDurableCode?: (input: { target: string }) => Promise<unknown>;
	/** Read one durable Code Mode execution. */
	getCodeExecution?: (input: { execution_id: string }) => Promise<unknown>;
	/** List this tedi's durable Code Mode execution history. */
	listCodeExecutions?: (input: { limit?: number }) => Promise<unknown>;
	/** Approve the next pending action and resume the exact recorded program. */
	approveCodeExecution?: (input: { execution_id: string }) => Promise<unknown>;
	/** Reject one pending action and terminate its durable execution. */
	rejectCodeExecution?: (input: {
		execution_id: string;
		seq: number;
	}) => Promise<unknown>;
	/** Run registered connector compensations in reverse order. */
	rollbackCodeExecution?: (input: { execution_id: string }) => Promise<unknown>;
	recoverCodeExecution?: (input: { execution_id: string }) => Promise<unknown>;
	/**
	 * Read-only D1 audit of this tedi's durable memory facts. Intended for
	 * provenance and quality inspection where fuzzy graph search is insufficient.
	 */
	brainAudit?: (input: BrainAuditMcpInput) => Promise<unknown>;
	conversationGet: (input: { session_key: string }) => Promise<unknown>;
	conversationsList: (input: { limit?: number }) => Promise<unknown>;
	messagesRead: (input: {
		session_key: string;
		limit?: number;
	}) => Promise<unknown>;
	messagesSend: (input: {
		session_key: string;
		text: string;
		trace_id?: string;
		evaluation?: import("@tedix/api-contract/schemas/evaluation-context").EvaluationRequest;
		executionRestriction?: import("@tedix/api-contract/schemas/turn-execution-restriction").TurnExecutionRestriction;
		/**
		 * STABLE client-generated id for this message — the turnKey for the turn's
		 * runId. A redelivery carrying the same id dedups to the same runId, so the
		 * caller (mesh sender) MUST supply it; there is no server-side fallback.
		 */
		client_request_id: string;
		/**
		 * Optional attachments (base64-`content` data URLs). Audio is transcribed
		 * at the body via `@tedix/voice/stt`; non-audio files are surfaced as a
		 * context note. Lets a Tedix OS voice-only note (empty `text`) carry the clip.
		 */
		attachments?: Array<{
			content: string;
			fileName: string;
			mimeType: string;
			type: "audio" | "file" | "image";
		}>;
	}) => Promise<unknown>;
	/**
	 * Read any assigned MCP resource by server ID + URI — the progressive
	 * disclosure reader for skill:// guidance. Mirrors the chat loop's
	 * `mcp_read_resource` AI SDK tool so external MCP callers get the same
	 * skills-over-MCP surface as the model. Optional: omitted when the tedi has
	 * no MCP runtime bound (e.g. unauthenticated edge probes).
	 */
	readResource?: (input: { server: string; uri: string }) => Promise<unknown>;
	/**
	 * Read direct children of an assigned MCP directory resource. Complements
	 * `readResource` for the Skills extension's optional directoryRead flow.
	 */
	readDirectory?: (input: {
		cursor?: string;
		server: string;
		uri: string;
	}) => Promise<unknown>;
	/**
	 * Cross-tedi mesh send: deliver a message to a PEER tedi in the SAME
	 * organization and return its reply. The peer runs the message through its
	 * own canonical loop (session + ledger + brain + tools), so it lands a
	 * first-class turn on the receiving side. Server-internal DO→DO path — no
	 * peer MCP token required. Optional: omitted when the tedi has no mesh
	 * capability bound (e.g. unauthenticated edge probes).
	 */
	sendTediMessage?: (input: {
		target: string;
		text: string;
		session_key?: string;
		client_request_id: string;
	}) => Promise<unknown>;
	/**
	 * Manage this tedi's scheduled jobs. Backed
	 * by the Agents SDK durable scheduler (`schedule`/`scheduleEvery`/
	 * `listSchedules`/`cancelSchedule`) on the DO — SQLite-persisted, alarm-woken.
	 * A fired job injects its message as a real tedi turn (parity with the
	 * `agentTurn` routing). Optional: omitted on unauthenticated edge probes.
	 */
	cron?: (input: CronToolInput) => Promise<unknown>;
	/**
	 * Propose committing durable workspace repo/ edits through the approval-gated
	 * GitHub API path. This never writes directly from the MCP call.
	 */
	repoCommit?: (input: RepoCommitMcpInput) => Promise<unknown>;
	/** Read sanitized repo_commit execution status without executing drains. */
	repoCommitStatus?: (input: RepoCommitStatusMcpInput) => Promise<unknown>;
	/** Drain approved/rejected repo_commit approvals and report ledger status. */
	repoCommitDrain?: (input: RepoCommitDrainMcpInput) => Promise<unknown>;
	/**
	 * List files in the tedi's canonical Cloudflare Artifacts repo — the
	 * durable, tenant-owned small-state store for skill workflows and other
	 * automation. Distinct
	 * from the scratch workspace above.
	 */
	listArtifactFiles?: (input: {
		prefix?: string;
		limit?: number;
	}) => Promise<unknown>;
	/** Read one UTF-8 text file from the tedi's canonical Artifacts repo. */
	readArtifactFile?: (input: {
		path: string;
		maxChars?: number;
		evaluationInstructions?: boolean;
	}) => Promise<unknown>;
	/**
	 * Write one UTF-8 text file to the tedi's canonical Artifacts repo — git-
	 * committed and pushed. Use for small durable state that should survive
	 * between skill-workflow runs.
	 */
	writeArtifactFile?: (input: {
		path: string;
		content: string;
		message?: string;
	}) => Promise<unknown>;
}

export interface TediMcpAuditEvent {
	action: "mcp.tool.denied" | "mcp.tool.execute";
	actorId: string;
	actorType: TediMcpCaller["principalType"];
	metadata: Record<string, unknown>;
	resourceId: string;
}

export type BrainAuditMcpInput = {
	scope?: "self" | "org" | "visible" | "all";
	topic_key_state?: "any" | "missing" | "present";
	review_status?: string;
	priority?: string;
	use_policy?: string;
	fact_type?: string;
	status?: string;
	source_session_id?: string;
	source_prefix?: string;
	producer?: string;
	search?: string;
	include_archived?: boolean;
	limit?: number;
	offset?: number;
	order_by?: "created_desc" | "updated_desc";
};

export type RepoCommitMcpInput = {
	baseRef?: string;
	branch: string;
	deletePaths?: string[];
	message: string;
	openPr?: boolean;
	paths: string[];
	prBase?: string;
};

export type RepoCommitDrainMcpInput = {
	approvalRequestId?: string;
	executionLedgerId?: string;
};

export type RepoCommitStatusMcpInput = {
	approvalRequestId?: string;
	executionLedgerId?: string;
};

export async function handleMcp(
	request: Request,
	tediSlug: string,
	tools: AgentMcpTools,
	env?: {
		LOADER?: WorkerLoader;
		codeModeExtras?: CodeModeExtras;
		codeModeExtraInstructions?: string[];
	},
): Promise<Response> {
	const protocolError = enforceSupportedMcpProtocol(request);
	if (protocolError) return protocolError;
	const traceId = requestTraceId(request);
	const caller = decodeTediMcpCaller(request);
	if (!caller) {
		return Response.json(
			{
				error: "invalid_token",
				message: "Missing edge-derived MCP caller context",
			},
			{ status: 401 },
		);
	}
	const denied = await rejectUnauthorizedToolCall(
		request,
		caller,
		tools.recordMcpAuditEvent,
	);
	if (denied) return denied;
	// Prompts and resources are config-driven: content comes from files in the
	// tedi's Artifacts repo (`prompts/*.md` for prompts, any repo file for
	// resources), so the surface only implements prompts/* and resources/* when
	// both artifact readers are bound. Constructing the server WITH those
	// capabilities installs the SDK's prompts/list + prompts/get and
	// resources/list + resources/read + resources/templates/list handlers up
	// front, so an empty repo serves honest empty lists instead of "Method not
	// found". listChanged is false: this transport is stateless, so no
	// list_changed notification can ever be delivered.
	const artifactTools =
		tools.listArtifactFiles && tools.readArtifactFile
			? {
					listArtifactFiles: tools.listArtifactFiles,
					readArtifactFile: tools.readArtifactFile,
				}
			: undefined;
	const server = createMcpServer(
		{
			name: `tedi-runtime-${tediSlug}`,
			version: "0.1.0",
		},
		artifactTools
			? {
					capabilities: {
						prompts: { listChanged: false },
						resources: { listChanged: false },
					},
				}
			: undefined,
	);

	const loader = env?.LOADER;

	enforceToolAuthorization(server, caller, traceId, tools.recordMcpAuditEvent);
	registerPlatformTools(server, tools, traceId);

	// The server is rebuilt per request, so the bounded Artifacts read behind
	// prompt registration is gated on the request actually being a prompts/*
	// method — modern callers declare it via the SEP-2243 `Mcp-Method` header.
	// A prompts/* call WITHOUT the header serves the empty list installed
	// above (legacy callers lose nothing they had: the surface was tools-only).
	const mcpMethod = request.headers.get("Mcp-Method")?.trim() ?? "";
	if (artifactTools && mcpMethod.startsWith("prompts/")) {
		await registerTediPrompts(server, artifactTools, mcpMethod);
	}

	// Same SEP-2243 gate for resources/*: the `artifact:///{+file_path}`
	// template registers I/O-free (covers resources/read of any path plus
	// resources/templates/list); only resources/list pays the bounded Artifacts
	// listing. Other requests see zero added I/O.
	if (artifactTools && mcpMethod.startsWith("resources/")) {
		await registerTediArtifactResources(server, artifactTools, mcpMethod);
	}

	if (loader && (await shouldHydrateCodeModeForMcpRequest(request))) {
		const innerServer = createMcpServer({
			name: `tedi-runtime-${tediSlug}-inner`,
			version: "0.1.0",
		});
		enforceToolAuthorization(
			innerServer,
			caller,
			traceId,
			tools.recordMcpAuditEvent,
		);
		registerPlatformTools(innerServer, tools, traceId);
		try {
			await registerCodeModeTools(server, innerServer, {
				loader,
				tediId: tediSlug,
				timeoutMs: CODE_MODE_TIMEOUT_MS,
				traceContext: { surface: "tedi-runtime-mcp", traceId },
				// A skill workflow parses messages_read in code; the model budget
				// hid a settled judge reply behind the truncation envelope.
				machineCaller: skillWorkflowRunId(request) !== undefined,
				extras: env?.codeModeExtras,
				extraInstructions: env?.codeModeExtraInstructions,
			});
		} catch (err) {
			console.warn(
				"[tedi-runtime-mcp] Code Mode setup failed, falling back to standard tools",
				{ exception: exceptionTopology(err) },
			);
		}
	}

	const origin = request.headers.get("Origin") ?? "*";
	return mountMcp(server, request, {
		route: "/mcp",
		cors: { origin },
		discover: {
			serverInfo: {
				name: `tedi-runtime-${tediSlug}`,
				version: "0.1.0",
			},
			// `prompts`/`resources` mirror the edge's static declaration in
			// apps/mcp (the transport does not auto-derive them): declared
			// whenever the artifact readers are bound, because the discover
			// request itself never carries a prompts/* or resources/* Mcp-Method
			// — gating the declaration on a successful per-request listing would
			// mean the capabilities are never advertised.
			capabilities: {
				tools: {},
				...(artifactTools ? { prompts: {}, resources: {} } : {}),
			},
		},
		taskHandlers: tools.taskHandlers,
		// 2026-07-28 completion/complete: the transport implements the method and
		// auto-advertises the `completions` capability when a handler is mounted.
		completionHandler: buildTediCompletionHandler(tools),
	});
}
