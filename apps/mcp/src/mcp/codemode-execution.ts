import type { OwnerHostSession } from "./owner-host-session";
import {
	CODEMODE_NAMESPACE,
	CODEMODE_CATALOG_TOOLS,
} from "./codemode-catalog-entries";
import { CodeModeAuthorizationError } from "./codemode-auth";
import { type CallToolResult } from "@modelcontextprotocol/server";
import { IdenticalFailureBudget } from "@tedix/tedi-codemode-core/failure-budget";
import { type CompletionEvidence } from "@tedix/api-contract/schemas/execution-evidence";
import { type ActionReceipt } from "@tedix/api-contract/utils/action-receipt";
import {
	type OwnedReadObservation,
	type OwnedConnectedCollectionRead,
} from "@tedix/mcp-shared/read-observation-receipt";
import type { PrivateDraftPreview } from "@tedix/api-contract/schemas/tedi-guest-turn";
import { type ServerContext } from "./server-context";
import { type NamespaceGroup } from "@tedix/mcp-shared/compact-types";
import { type ToolProvider, type ResolvedProvider } from "@cloudflare/codemode";

export function runSerializedSideEffect<T>(
	executionRefs: CodeModeExecutionRefs,
	fn: () => Promise<T>,
): Promise<T> {
	const run = executionRefs.sideEffectQueue.catch(() => undefined).then(fn);
	executionRefs.sideEffectQueue = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}

const CODEMODE_PROVIDER_TYPES = [
	"declare namespace codemode {",
	"  /** Inspect this Code Mode execution context for live proof, audit correlation, and current gateway/tool counts. */",
	'  function __runtime(): Promise<{ mode: "stateless"; surface: "mcp-gateway"; executionId: string | null; appId: string; appSlug: string; organizationId: string | null; defaultOrganization?: { id: string; slug: string }; selectedOrganizations?: Array<{ id: string; slug: string; tenantId: string }>; traceId: string; actor: { authType: string; userId: string | null; tediId: string | null; clientId: string | null; externalAgentPrincipalId: string | null; externalAgentSessionId: string | null; externalAgentHarness: string | null; externalAgentModel: string | null }; toolCount: number; namespaceCount: number; modules: string[]; executionSurface: { kind: "mcp-gateway"; surfaceId: string; sessionIds: string[]; participantIds: string[] } }>; ',
	"}",
].join("\n");

/**
 * Cumulative inner-call argument+result chars one Code Mode execution may
 * move before the gateway refuses further calls. Results count the structured
 * content the sandbox receives. A Connect program that read 17 results of
 * about 0.5 MB each (8.9 MB in total) next to an 18k-row discovery catalog
 * exceeded the 128 MB isolate (`exceededMemory`, 19 Dec 2026), so the budget
 * leaves several times that headroom for the copies each result needs.
 */
export const CODEMODE_INNER_PAYLOAD_BUDGET_CHARS = 4 * 1024 * 1024;

/** Thrown when an inner call would cross {@link CODEMODE_INNER_PAYLOAD_BUDGET_CHARS}. */
export class CodeModePayloadBudgetError extends Error {}

export interface CodeModeExecutionRefs {
	signal?: AbortSignal;
	authorizationDenial: CodeModeAuthorizationError | undefined;
	secretEgressError?: {
		message: string;
		code?: string;
		status?: number;
		retryable?: boolean;
	};
	approvalResult: CallToolResult | undefined;
	approvalExtra: { _meta?: Record<string, unknown> } | undefined;
	approvalSource: string | undefined;
	replayUnsafeBuiltinCalls: number;
	executionId: string | undefined;
	paymentExtra: { _meta?: Record<string, unknown> } | undefined;
	paymentResponses: Record<string, unknown>[];
	rpcCallCount: number;
	runEventLongPollUsed?: boolean;
	/**
	 * Serialized chars of inner-call arguments and results this execution has
	 * moved so far. Each inner result is serialized several times on the way
	 * back to the sandbox (evidence walks, analytics sizing, the transport
	 * copy), so a program of page-sized calls can exhaust the Worker's CPU or
	 * memory and die as a bare 1102 with no result and no receipts. The budget
	 * stops the run with a clear error while receipts still report which calls
	 * already committed.
	 */
	innerPayloadChars: number;
	/** The payload-budget refusal is recorded once per execution. */
	payloadBudgetRefusalRecorded: boolean;
	/** Inner calls that stopped because no credential was on file. */
	credentialMissingCalls: number;
	rpcNamespaces: Set<string>;
	appliedHighRiskWrite?: true;
	/**
	 * Opaque strings (product refs, cursors, IDs) each tool namespace returned in
	 * this execution; the same namespace may be handed them back past the
	 * secret-egress opaque-token check.
	 */
	returnedOpaqueByNamespace: Map<string, Set<string>>;
	sideEffectQueue: Promise<void>;
	failureBudget: IdenticalFailureBudget;
	/** Discovery-option telemetry: how the model actually discovers. */
	discoverCalls: number;
	discoverParameterRequests: number;
	/** Serialized chars of discover.* results this execution received. */
	discoverResultChars: number;
	/** Dynamic Worker loads this execution started; 0 = worker-free path. */
	workerLoads: number;
	trust: { untrusted: Set<string>; trusted: Set<string> };
	/** Receipts recorded by the executor even when the program projects the result. */
	toolReceipts: {
		operation: string;
		status: CompletionEvidence["status"];
		readOnly?: true;
		error?: string;
		actionReceipt?: ActionReceipt;
	}[];
	credentialReceipts?: { call: number; credential: Record<string, unknown> }[];
	/** Exact inner workflow run identities, retained even if JS returns a summary. */
	skillWorkflowRunIds: Set<string>;
	readObservations: OwnedReadObservation[];
	collectionReads: OwnedConnectedCollectionRead[];
	/** The draft link an inner call kept out of its result. */
	draftPreview?: PrivateDraftPreview;
	/** Verified owner-host Agent-Session for the current execution only. */
	ownerHostSession: OwnerHostSession | undefined;
}

/** Enumerating names must not allocate executable closures for the full catalog. */
export function lazyRecord<T>(
	names: string[],
	read: (name: string) => T,
): Record<string, T> {
	const known = new Set(names);
	return new Proxy(Object.create(null) as Record<string, T>, {
		ownKeys: () => names,
		getOwnPropertyDescriptor: (_, name) =>
			typeof name === "string" && known.has(name)
				? { configurable: true, enumerable: true }
				: undefined,
		get: (_, name) =>
			typeof name === "string" && known.has(name) ? read(name) : undefined,
	});
}

export function buildRuntimeProvider(
	serverCtx: ServerContext,
	executionRefs: CodeModeExecutionRefs,
	getCounts: () => {
		modules: string[];
		namespaceCount: number;
		toolCount: number;
	},
): ToolProvider {
	return {
		name: CODEMODE_NAMESPACE,
		tools: {
			__runtime: {
				description: CODEMODE_CATALOG_TOOLS.__runtime.description,
				execute: async () => {
					const executionId = executionRefs.executionId ?? null;
					const counts = getCounts();
					const defaultOrg =
						serverCtx.callerIdentity?.connectDefaultOrganization;
					// A Connect sign-in that skipped the organization choice carries no
					// selection in its token; this is how its client learns what it covers.
					const selectedOrgs =
						serverCtx.callerIdentity?.verifiedMultiOrgOrganizations;
					const userId = serverCtx.callerIdentity?.userId ?? null;
					const tediId = serverCtx.callerIdentity?.tediId ?? null;
					const externalAgentPrincipalId =
						serverCtx.callerIdentity?.externalAgentPrincipalId ?? null;
					const externalAgentSessionId =
						serverCtx.callerIdentity?.externalAgentSessionId ?? null;
					const participantIds = [
						tediId,
						externalAgentPrincipalId,
						userId,
					].filter(
						(value): value is string =>
							typeof value === "string" && value.length > 0,
					);
					return {
						mode: "stateless" as const,
						surface: "mcp-gateway" as const,
						executionId,
						appId: serverCtx.appId,
						appSlug: serverCtx.appSlug,
						organizationId: serverCtx.app.organizationId ?? null,
						...(defaultOrg
							? {
									defaultOrganization: {
										id: defaultOrg.organizationId,
										slug: defaultOrg.gatewaySlug.replace(/-unified$/, ""),
									},
								}
							: {}),
						...(selectedOrgs?.length
							? {
									selectedOrganizations: selectedOrgs.map((org) => ({
										id: org.organizationId,
										slug: org.gatewaySlug.replace(/-unified$/, ""),
										tenantId: org.descopeTenantId,
									})),
								}
							: {}),
						traceId: serverCtx.traceId,
						actor: {
							authType: serverCtx.callerIdentity?.authType ?? "anonymous",
							userId,
							tediId,
							clientId: serverCtx.callerIdentity?.clientId ?? null,
							externalAgentPrincipalId,
							externalAgentSessionId,
							externalAgentHarness:
								serverCtx.callerIdentity?.externalAgentHarness ?? null,
							externalAgentModel:
								serverCtx.callerIdentity?.externalAgentModel ?? null,
						},
						toolCount: counts.toolCount,
						namespaceCount: counts.namespaceCount,
						modules: counts.modules,
						executionSurface: {
							kind: "mcp-gateway" as const,
							surfaceId: `mcp-gateway:${serverCtx.appId}`,
							sessionIds: [externalAgentSessionId, executionId].filter(
								(value): value is string => Boolean(value),
							),
							participantIds,
						},
					};
				},
			},
		},
		types: CODEMODE_PROVIDER_TYPES,
	};
}

// =============================================================================
// PROVIDER RESOLUTION
// =============================================================================

// The SDK dispatcher preserves only Error.message. Encode structured errors
// on that channel and reconstruct an Error inside the sandbox, after RPC.
const INNER_ERROR_PREFIX = "tedix:inner-tool-error:";
export function withInnerErrorTransport(
	provider: ResolvedProvider,
): ResolvedProvider {
	const names = Object.keys(provider.fns);
	return {
		...provider,
		fns: lazyRecord(names, (name) => async (...args: unknown[]) => {
			try {
				return await provider.fns[name]!(...args);
			} catch (error) {
				const detail = error as { code?: unknown; status?: unknown } | null;
				if (
					error instanceof Error &&
					(typeof detail?.code === "string" ||
						typeof detail?.status === "number")
				) {
					throw new Error(
						INNER_ERROR_PREFIX +
							JSON.stringify({
								message: error.message,
								code: detail.code,
								status: detail.status,
							}),
					);
				}
				throw error;
			}
		}),
		get prelude() {
			return [
				provider.prelude,
				// Decode once per namespace at the RPC boundary. Touching every SDK
				// proxy property here pins two closures per tool, including aliases.
				`
    {
      const dispatcher = __dispatchers.${provider.name};
      __dispatchers.${provider.name} = { async call(...args) {
        const response = await dispatcher.call(...args);
        if (response.startsWith('{"error":')) {
          const data = JSON.parse(response);
          if (typeof data.error === "string" && data.error.startsWith(${JSON.stringify(INNER_ERROR_PREFIX)})) {
            const detail = JSON.parse(data.error.slice(${INNER_ERROR_PREFIX.length}));
            throw Object.assign(new Error(detail.message), { code: detail.code, status: detail.status });
          }
        }
        return response;
      } };
    }`,
			]
				.filter(Boolean)
				.join("\n");
		},
	};
}

/**
 * Sandbox code that exposes every provider namespace on `globalThis`. Each
 * property is a getter that returns the namespace binding on first access, so
 * `globalThis[ns]` and `const api = globalThis["ns"]` reach the same proxy as a
 * literal `ns.tool()` call. Names are identifiers the executor has validated.
 */
export function namespaceGlobalsPrelude(names: readonly string[]): string {
	const identifiers = [...new Set(names)].filter((name) =>
		/^[A-Za-z_$][\w$]*$/.test(name),
	);
	if (identifiers.length === 0) return "";
	const getters = identifiers
		.map((name) => `[${JSON.stringify(name)}, () => ${name}]`)
		.join(", ");
	return `    this.setGatewayNamespaces([${getters}]);`;
}

/**
 * Convert namespace groups into resolved providers for the executor.
 */
export function buildProviders(
	namespaceGroups: Map<string, NamespaceGroup>,
): ResolvedProvider[] {
	const providers: ResolvedProvider[] = [];

	for (const [ns, group] of namespaceGroups) {
		const fns = group.fns as ResolvedProvider["fns"];
		providers.push({
			name: ns,
			// SDK enumeration must not construct executable handlers.
			fns: lazyRecord(
				Object.keys(group.fns),
				(name) =>
					(...args: unknown[]) =>
						fns[name]!(...args),
			),
		});
	}

	return providers;
}
