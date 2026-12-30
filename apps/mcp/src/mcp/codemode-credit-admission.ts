import { type ServerContext } from "./server-context";
import { type CodeModeExecutionRefs } from "./codemode-execution";
import { IdenticalFailureBudget } from "@tedix/tedi-codemode-core/failure-budget";
import {
	CODEMODE_NAMESPACE,
	projectedToolIdentity,
} from "./codemode-catalog-entries";
import { CONTRACT_MCP_ROUTES } from "@tedix/api-contract/generated/contract-mcp-routes";

export function createExecutionRefs(): CodeModeExecutionRefs {
	return {
		authorizationDenial: undefined,
		secretEgressError: undefined,
		approvalResult: undefined,
		approvalExtra: undefined,
		approvalSource: undefined,
		replayUnsafeBuiltinCalls: 0,
		executionId: undefined,
		paymentExtra: undefined,
		paymentResponses: [],
		rpcCallCount: 0,
		innerPayloadChars: 0,
		payloadBudgetRefusalRecorded: false,
		credentialMissingCalls: 0,
		rpcNamespaces: new Set(),
		returnedOpaqueByNamespace: new Map(),
		sideEffectQueue: Promise.resolve(),
		failureBudget: new IdenticalFailureBudget(),
		discoverCalls: 0,
		discoverParameterRequests: 0,
		discoverResultChars: 0,
		workerLoads: 0,
		toolReceipts: [],
		trust: { untrusted: new Set(), trusted: new Set() },
		skillWorkflowRunIds: new Set(),
		readObservations: [],
		collectionReads: [],
		ownerHostSession: undefined,
	};
}

/**
 * Routes that stay open to an organization at its credit limit (`mcp.metered`
 * is false): billing reads and writes that recover it.
 */
let creditExemptEndpoints: ReadonlySet<string> | undefined;
function isCreditExemptEndpoint(endpoint: string): boolean {
	creditExemptEndpoints ??= new Set(
		[...CONTRACT_MCP_ROUTES]
			.filter(([, mcp]) => mcp.metered === false)
			.map(([path]) => path),
	);
	return creditExemptEndpoints.has(endpoint);
}

/**
 * A direct call that needs no credits: discovery, the runtime identity
 * read, or a billing call that reads or lifts the organization's credit
 * limit.
 * A platform alias (`tedix.<tool>`, or `billing.<tool>` on Connect) is
 * checked as the tool it runs.
 */
export function skipsCreditAdmission(
	serverCtx: ServerContext,
	namespaceOverrides: Record<string, string> | undefined,
	platformOwners: ReadonlyMap<string, string>,
	callable: string,
): boolean {
	if (
		callable.startsWith("discover.") ||
		callable === `${CODEMODE_NAMESPACE}.__runtime`
	)
		return true;
	callable = platformOwners.get(callable) ?? callable;
	const matches = [...serverCtx.loadedTools].filter(
		([toolId, tool]) =>
			projectedToolIdentity(toolId, tool, namespaceOverrides).ownerKey ===
			callable,
	);
	if (matches.length === 0) return false;
	// Stored code has its own wallet admission, including when called directly.
	return matches.every(
		([, { config }]) =>
			config?.transport === "code" ||
			(config?.transport === "rpc" &&
				typeof config.endpoint === "string" &&
				isCreditExemptEndpoint(config.endpoint)),
	);
}
