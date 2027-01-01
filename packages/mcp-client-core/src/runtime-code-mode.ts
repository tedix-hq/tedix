import type { PrivateDraftPreview } from "@tedix/api-contract/schemas/tedi-guest-turn";
import { APPLIED_HIGH_RISK_WRITE } from "@tedix/api-contract/utils/codemode-execution-receipt";
import { projectCatalogMeta } from "@tedix/mcp-shared/catalog-projection";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	MCP_STRUCTURED_CALL_META_KEY,
	McpStructuredCallCapabilitySchema,
	McpNativeCatalogCapabilitySchema,
	MCP_NATIVE_CATALOG_META_KEY,
} from "@tedix/api-contract/schemas/mcp-native-transport";
import {
	READ_COLLECTIONS_META_KEY,
	READ_OBSERVATIONS_META_KEY,
	parseOwnedConnectedCollectionReads,
	parseOwnedReadObservations,
	type OwnedConnectedCollectionRead,
	type OwnedReadObservation,
} from "@tedix/mcp-shared/read-observation-receipt";
import {
	CMS_DRAFT_PREVIEW_META_KEY,
	personalAccountProviders,
	readCmsDraftPreview,
	stripCodeModeExecutionEnvelope,
	unwrapCallToolResult,
} from "@tedix/mcp-shared/tool-result";
import type { McpClientManager } from "./client-manager.js";
import type { TedixMcpToolCallRecord } from "./runtime.js";
import type { McpElicitationResolver, PrivateCallMeta } from "./types.js";
import {
	codeResultCompletionEvidence,
	codeResultIdentity,
	codeResultProjection,
	truncate,
} from "./runtime-result-retention.js";

export interface RuntimeCodeModeHost {
	readonly manager: Pick<
		McpClientManager,
		"listConnections" | "listTools" | "callTool"
	>;
	readonly toolCallLog: TedixMcpToolCallRecord[];
}

const CALLABLE_RE = /^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)$/;

function codeModeErrorWithGuidance(error: unknown): Error {
	const message = error instanceof Error ? error.message : String(error);
	const corrections: string[] = [];
	if (/Code generation from strings disallowed/i.test(message)) {
		corrections.push(
			"eval and Function are prohibited by the sandbox; discover with `discover.search({ query, includeParameters: true })`, inspect the returned array and parameter schema, then call the exact `namespace.tool(args)` in a subsequent invocation or use `tedix_mcp_call_tool({ callable, args })`; do not use eval, globalThis lookup, search.results, or guessed argument names",
		);
	}
	if (
		/program must evaluate to (?:a )?function|expected (?:an? )?(?:async )?function(?: expression)?/i.test(
			message,
		)
	) {
		corrections.push(
			"submit exactly one uninvoked async arrow function expression, for example `async () => await discover.list_namespaces()`; do not submit an IIFE, statement block, or call the arrow function yourself",
		);
	}
	if (/\b[A-Za-z_$][\w$]* is not defined\b/i.test(message)) {
		corrections.push(
			"use the namespace-qualified callable returned by discovery, for example `cto.exec(args)`, never a bare name such as `exec(args)`",
		);
	}
	if (corrections.length === 0) {
		return error instanceof Error ? error : new Error(message);
	}
	return new Error(
		`${message}\nCode Mode correction: ${corrections.join("; ")}.`,
	);
}

export const APPLIED_HIGH_RISK_WRITE_ON_ERROR = Symbol(
	"appliedHighRiskWriteOnError",
);

const READ_OBSERVATIONS_ON_ERROR = Symbol("readObservationsOnError");
const COLLECTION_READS_ON_ERROR = Symbol("collectionReadsOnError");
type ErrorWithReadObservations = Error & {
	[READ_OBSERVATIONS_ON_ERROR]?: OwnedReadObservation[];
	[COLLECTION_READS_ON_ERROR]?: OwnedConnectedCollectionRead[];
};

function attachReadObservationsToError(
	error: Error,
	readObservations: OwnedReadObservation[],
	collectionReads: OwnedConnectedCollectionRead[],
): ErrorWithReadObservations {
	if (readObservations.length > 0) {
		Object.defineProperty(error, READ_OBSERVATIONS_ON_ERROR, {
			value: readObservations,
			enumerable: false,
		});
	}
	if (collectionReads.length > 0) {
		Object.defineProperty(error, COLLECTION_READS_ON_ERROR, {
			value: collectionReads,
			enumerable: false,
		});
	}
	return error;
}

export function readObservationsFromError(
	error: unknown,
): OwnedReadObservation[] {
	return error instanceof Error
		? ((error as ErrorWithReadObservations)[READ_OBSERVATIONS_ON_ERROR] ?? [])
		: [];
}

export function collectionReadsFromError(
	error: unknown,
): OwnedConnectedCollectionRead[] {
	return error instanceof Error
		? ((error as ErrorWithReadObservations)[COLLECTION_READS_ON_ERROR] ?? [])
		: [];
}

export function jsonArg(value: unknown): string {
	return JSON.stringify(value ?? {});
}

export type ToolExecutionOutcome = {
	result: unknown;
	resultIdentity?: Record<string, unknown>;
	resultProjection?: Record<string, unknown>;
	/** Executor-attested execution receipt; recorded beside the ledger result. */
	completionEvidence?: Record<string, unknown>;
	actionReceipts?: unknown[];
	appliedHighRiskWrite?: boolean;
	readObservations?: OwnedReadObservation[];
	collectionReads?: OwnedConnectedCollectionRead[];
	/** Providers whose personal account the gateway used for this call. */
	personalAccounts?: string[];
	/** Host-only; never part of `result`, a tool event or a log. */
	draftPreview?: PrivateDraftPreview;
};

function selectCodeServer(host: RuntimeCodeModeHost): string {
	const connections = host.manager.listConnections();
	if (connections.length === 0) {
		throw new Error("No assigned MCP servers connected");
	}
	const unified =
		connections.find((conn) => {
			const id = conn.serverId.toLowerCase();
			return (
				id.endsWith("-unified") &&
				id !== "tedix-unified" &&
				hasCodeTool(host.manager, conn.serverId)
			);
		}) ??
		connections.find(
			(conn) =>
				conn.serverId.toLowerCase() === "tedix-unified" &&
				hasCodeTool(host.manager, conn.serverId),
		);
	if (unified) {
		return unified.serverId;
	}
	const tedix = connections.find((conn) => {
		const id = conn.serverId.toLowerCase();
		return id === "tedix" && hasCodeTool(host.manager, conn.serverId);
	});
	if (tedix) {
		return tedix.serverId;
	}
	const withCode = connections.find((conn) =>
		hasCodeTool(host.manager, conn.serverId),
	);
	if (!withCode) {
		// Embed per-connection tool diagnostics in the error (the runtime
		// ledger captures tool.failed payloads, but prod log sampling drops
		// internal console logs). `[tools=0]` => connection has no tools;
		// `[tools=N:get_order_details,...]` with no `code` => served RAW tools
		// (Code Mode not applied on this connection/refresh).
		const diag = connections
			.map((c) => {
				const names = host.manager.listTools(c.serverId).map((t) => t.name);
				const sample = names.slice(0, 4).join(",");
				return `${c.serverId}[tools=${names.length}${sample ? `:${sample}` : ""}]`;
			})
			.join("; ");
		throw new Error(
			`No connected MCP server exposes Code Mode. Connected: ${diag}`,
		);
	}
	return withCode.serverId;
}

export function hasCodeTool(
	manager: Pick<McpClientManager, "listTools">,
	serverId: string,
): boolean {
	return manager.listTools(serverId).some((tool) => tool.name === "code");
}

export async function callCode(
	host: RuntimeCodeModeHost,
	code: string,
	signal?: AbortSignal,
	privateMeta?: PrivateCallMeta,
	resolver?: McpElicitationResolver,
): Promise<ToolExecutionOutcome> {
	const serverId = selectCodeServer(host);
	return callCodeOnServer(host, serverId, code, signal, privateMeta, resolver);
}

export async function callCodeOnServer(
	host: RuntimeCodeModeHost,
	serverId: string,
	code: string,
	signal?: AbortSignal,
	privateMeta?: PrivateCallMeta,
	resolver?: McpElicitationResolver,
	invocation?: { callable: string; args: Record<string, unknown> },
): Promise<ToolExecutionOutcome> {
	let readObservations: OwnedReadObservation[] = [];
	let collectionReads: OwnedConnectedCollectionRead[] = [];
	let appliedHighRiskWrite = false;
	try {
		const result = await host.manager.callTool(
			serverId,
			"code",
			invocation ? { invocation } : { code },
			// Turn-abort cost protection: the manager threads this into its
			// tasks/get polling loop and fires a best-effort tasks/cancel so the
			// upstream stops executing when the turn is aborted.
			{ signal, privateMeta, onTaskInputRequired: resolver ?? null },
		);
		appliedHighRiskWrite =
			(result as { _meta?: Record<string, unknown> })._meta?.[
				APPLIED_HIGH_RISK_WRITE
			] === true;
		readObservations = parseOwnedReadObservations(
			(result as { _meta?: Record<string, unknown> })._meta?.[
				READ_OBSERVATIONS_META_KEY
			],
		);
		collectionReads = parseOwnedConnectedCollectionReads(
			(result as { _meta?: Record<string, unknown> })._meta?.[
				READ_COLLECTIONS_META_KEY
			],
		);
		const personalAccounts = personalAccountProviders(
			(result as { _meta?: Record<string, unknown> })._meta,
		);
		const draftPreview = readCmsDraftPreview(
			(result as { _meta?: Record<string, unknown> })._meta?.[
				CMS_DRAFT_PREVIEW_META_KEY
			],
		);
		const normalized = unwrapCallToolResult(result, "code");
		host.toolCallLog.push({
			name: "code",
			args: invocation
				? { invocation: { callable: invocation.callable } }
				: { code: truncate(code, 1000) },
			ok: true,
			serverId,
		});
		const resultIdentity = codeResultIdentity(normalized);
		const resultProjection = codeResultProjection(normalized);
		const completionEvidence = codeResultCompletionEvidence(normalized);
		const actionReceipts =
			normalized &&
			typeof normalized === "object" &&
			"actionReceipts" in normalized &&
			Array.isArray(normalized.actionReceipts)
				? normalized.actionReceipts
				: [];
		return {
			result: stripCodeModeExecutionEnvelope(normalized),
			...(appliedHighRiskWrite ? { appliedHighRiskWrite } : {}),
			...(actionReceipts.length ? { actionReceipts } : {}),
			...(resultIdentity ? { resultIdentity } : {}),
			...(resultProjection ? { resultProjection } : {}),
			...(completionEvidence ? { completionEvidence } : {}),
			...(readObservations.length > 0 ? { readObservations } : {}),
			...(collectionReads.length > 0 ? { collectionReads } : {}),
			...(personalAccounts.length > 0 ? { personalAccounts } : {}),
			...(draftPreview ? { draftPreview } : {}),
		};
	} catch (error) {
		const guidedError = codeModeErrorWithGuidance(error);
		if (appliedHighRiskWrite)
			Object.defineProperty(guidedError, APPLIED_HIGH_RISK_WRITE_ON_ERROR, {
				value: true,
			});
		host.toolCallLog.push({
			name: "code",
			args: invocation
				? { invocation: { callable: invocation.callable } }
				: { code: truncate(code, 1000) },
			ok: false,
			serverId,
			error: guidedError.message,
		});
		throw attachReadObservationsToError(
			guidedError,
			readObservations,
			collectionReads,
		);
	}
}

export async function executeCode(
	host: RuntimeCodeModeHost,
	args: Record<string, unknown>,
	signal?: AbortSignal,
	preferredCodeServerId?: string | null,
	resolver?: McpElicitationResolver,
): Promise<ToolExecutionOutcome> {
	const code = String(args.code ?? "").trim();
	if (!code) throw new Error("code is required");
	return preferredCodeServerId
		? await callCodeOnServer(
				host,
				preferredCodeServerId,
				code,
				signal,
				undefined,
				resolver,
			)
		: await callCode(host, code, signal, undefined, resolver);
}

export async function listNamespaces(
	host: RuntimeCodeModeHost,
	args: Record<string, unknown>,
	signal?: AbortSignal,
	resolver?: McpElicitationResolver,
): Promise<ToolExecutionOutcome> {
	const includeTools = Boolean(args.includeTools);
	return await callCode(
		host,
		`async () => await discover.list_namespaces(${jsonArg({ includeTools })})`,
		signal,
		undefined,
		resolver,
	);
}

export async function searchTools(
	host: RuntimeCodeModeHost,
	args: Record<string, unknown>,
	signal?: AbortSignal,
	resolver?: McpElicitationResolver,
): Promise<ToolExecutionOutcome> {
	const query = String(args.query ?? "").trim();
	if (!query) throw new Error("query is required");
	const limit =
		typeof args.limit === "number" && Number.isFinite(args.limit)
			? Math.max(1, Math.min(25, Math.floor(args.limit)))
			: 10;
	const includeParameters = Boolean(args.includeParameters);
	const input = { query, limit, includeParameters };
	const serverId = selectCodeServer(host);
	const tools = host.manager.listTools(serverId);
	const searches = tools.filter((tool) => {
		const marker = tool.meta?.[MCP_NATIVE_CATALOG_META_KEY];
		if (marker === undefined) return false;
		return (
			McpNativeCatalogCapabilitySchema.parse(marker).endpoint ===
			"catalog/search"
		);
	});
	const search = searches[0];
	if (
		searches.length > 1 ||
		(search && tools.filter((tool) => tool.name === search.name).length !== 1)
	)
		throw new Error("Native discovery tool is ambiguous");
	if (search) {
		const options = { signal, onTaskInputRequired: resolver ?? null };
		// Inventory selects the wire name; dispatch checks fresh caller authorization.
		const result = unwrapCallToolResult(
			await host.manager.callTool(
				serverId,
				search.name,
				{ ...input, includeMetadata: false },
				options,
			),
			search.name,
		);
		if (
			!isRecord(result) ||
			!Array.isArray(result.results) ||
			!result.results.every(isRecord)
		)
			throw new Error("Native discovery returned invalid results");
		const rows = result.results.map((row) =>
			projectCatalogMeta(row, includeParameters, false),
		);
		host.toolCallLog.push({
			name: search.name,
			args: input,
			ok: true,
			serverId,
		});
		return {
			result: rows,
		};
	}
	return await callCodeOnServer(
		host,
		serverId,
		// Match native search: callers describing a tool need its read-only hint.
		`async () => await discover.search(${jsonArg(includeParameters ? { ...input, detail: "full" } : input)})`,
		signal,
		undefined,
		resolver,
	);
}

export async function callUnifiedTool(
	host: RuntimeCodeModeHost,
	args: Record<string, unknown>,
	signal?: AbortSignal,
	privateMeta?: PrivateCallMeta,
	resolver?: McpElicitationResolver,
): Promise<ToolExecutionOutcome> {
	const callable = String(args.callable ?? "").trim();
	const match = callable.match(CALLABLE_RE);
	if (!match) {
		throw new Error(
			"callable must be a simple namespace.tool identifier, for example cms_tedix.search",
		);
	}
	const toolArgs =
		args.args && typeof args.args === "object" && !Array.isArray(args.args)
			? (args.args as Record<string, unknown>)
			: {};
	const serverId = selectCodeServer(host);
	const tools = host.manager.listTools(serverId);
	const advertised = tools.filter(
		(entry) => entry.meta?.[MCP_STRUCTURED_CALL_META_KEY] !== undefined,
	);
	for (const entry of advertised) {
		McpStructuredCallCapabilitySchema.parse(
			entry.meta![MCP_STRUCTURED_CALL_META_KEY],
		);
		if (entry.name !== "code")
			throw new Error("Structured invocation must belong to the code tool");
	}
	if (
		advertised.length > 1 ||
		(advertised.length &&
			tools.filter((entry) => entry.name === "code").length !== 1)
	)
		throw new Error("Structured invocation tool is ambiguous");
	if (advertised.length === 1)
		return callCodeOnServer(host, serverId, "", signal, privateMeta, resolver, {
			callable,
			args: toolArgs,
		});
	const [, namespace, tool] = match;
	return await callCodeOnServer(
		host,
		serverId,
		`async () => await ${namespace}.${tool}(${jsonArg(toolArgs)})`,
		signal,
		privateMeta,
		resolver,
	);
}
