import { type z as NativeZ } from "zod";
import { type McpNativeDescriptorSchema } from "@tedix/api-contract/schemas/mcp-native-transport";

export {
	callerTediNamespace,
	catalogFreshnessMeta,
	codeModeCollisionOwners,
	createCatalogToolEntry,
	humanizeWeakDescription,
	isTediNativeInterfaceTool,
	mirroredSkillWorkflowSurface,
	projectedToolIdentity,
	schemaFreshnessFromTool,
	splitCallable,
	tediNativeInterfaceGroups,
	workflowTediOwners,
} from "./codemode-catalog-entry-helpers";

/**
 * Back-reference from a request's private catalog row to the shared
 * `cachedCatalogProjection` descriptor. Scoring and schema matching key on
 * it, so every server built from the same snapshot revision reuses those
 * pure results instead of rescoring 16k rows per request.
 */
export const SHARED_CATALOG_PROJECTION = Symbol("sharedCatalogProjection");

export const CODEMODE_NAMESPACE = "codemode";

export const CODEMODE_TOOL_COUNT = 1;

export const CODEMODE_CATALOG_TOOLS = {
	__runtime: {
		name: "Inspect Code Mode Runtime",
		description:
			"Return this Code Mode execution context: executionId, app/org, selected Connect organizations, actor, traceId, tool counts, module names, and direct gateway execution-surface proof.",
		parameters: {
			type: "object",
			properties: {},
		},
	},
} satisfies Record<
	string,
	{
		name: string;
		description: string;
		parameters: Record<string, unknown>;
	}
>;

export interface CatalogToolAnnotations {
	destructiveHint?: boolean;
	readOnlyHint?: boolean;
	idempotentHint?: boolean;
	openWorldHint?: boolean;
}

export interface CatalogToolEntry {
	callable: string;
	organization?: string;
	namespace: string;
	tool: string;
	name: string;
	displayName: string;
	description: string;
	parameters?: Record<string, unknown>;
	annotations?: CatalogToolAnnotations;
	_meta?: Record<string, unknown>;
	outputSchema?: Record<string, unknown>;
	schemaFreshness?: CatalogSchemaFreshness;
	wire?: { name: string };
	native?: NativeZ.infer<typeof McpNativeDescriptorSchema>;
	equivalentTediOwners?: Array<{ namespace: string; callable: string }>;
	/**
	 * Caller-relative authorization, computed per request through
	 * `evaluateMcpToolScopeAuthorization` — the same seam the dispatch gates
	 * use, so discovery and enforcement cannot drift. Absent on host-owned
	 * namespaces (ui/codemode/flow), which have no D1 scope config.
	 */
	authorized?: boolean;
	requiredScopes?: string[];
	missingScopes?: string[];
	/**
	 * Set for this caller when the tool's credential is reachable only from the
	 * provider's embedded assistant session (signed host delegation).
	 */
	requiresEmbeddedSession?: true;
}

interface CatalogSchemaFreshness {
	dialect?: string;
	source?: string;
	sourceRef?: string;
	sourceHash?: string;
	syncedAt?: string;
	toolUpdatedAt?: string;
}

export interface CatalogSearchMatch {
	score: number;
	matchedTerms: string[];
	unmatchedTerms: string[];
}

export interface CatalogPageEntry {
	/** Ranking must not materialize full descriptors for rows outside the page. */
	score?: number;
	namespace: string;
	tool: string;
	meta: unknown;
}
