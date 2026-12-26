import {
	HookTurnContextInputSchema,
	HookWorkBoundaryInputSchema,
} from "@tedix/api-contract/schemas/hook-context";
import { RecentMemoryRevisionsInputSchema } from "@tedix/api-contract/schemas/memory-graph";
import { MemoryImportInputSchema } from "@tedix/api-contract/schemas/memory-import";
import {
	PLATFORM_CHECK_TOOL,
	PlatformCheckInputSchema,
} from "@tedix/api-contract/schemas/platform-check-verification";
import {
	SAVED_GATEWAY_VERIFICATION_TOOL,
	verifySavedGatewayInputSchema,
} from "@tedix/api-contract/schemas/dispatcher-health";
import type { ToolInputJsonSchema } from "@tedix/api-contract/schemas/tools";
import { zodToToolInputJsonSchema } from "@tedix/api-contract/utils/tool-json-schema";
import {
	MUTATING,
	READ_ONLY,
	type HomeSurfaceToolSpec,
} from "./home-surface-tool-spec";

const LIST_KERNEL_TRACE_BUNDLES_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		runId: {
			type: "string",
			minLength: 1,
			maxLength: 128,
			description: "Optional Home run id to filter to one kernel trace bundle.",
		},
		harnessVersionId: {
			type: "string",
			minLength: 1,
			maxLength: 128,
			description:
				"Optional kernel harness version id to filter trace bundles.",
		},
		limit: { type: "integer", minimum: 1, maximum: 200 },
	},
	additionalProperties: false,
};

const READ_DELEGATED_TEDI_TRACES_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		// A REFERENCE to the delegated tedi (a Home run's delegatedTediId), not the
		// caller's identity: allowExplicitTediId stays false so a tedi caller is
		// force-scoped to itself, while a human operator's reference passes through
		// to harness/listTraceBundles, which authorizes it via requireTediAccess.
		tediId: {
			type: "string",
			minLength: 1,
			maxLength: 128,
			description:
				"The delegated tedi's id (from a Home run's delegatedTediId).",
		},
		runId: {
			type: "string",
			minLength: 1,
			maxLength: 128,
			description:
				"Optional child run id (a Home run's childRunId) to filter to that delegated turn's bundle.",
		},
		harnessVersionId: {
			type: "string",
			minLength: 1,
			maxLength: 128,
			description: "Optional harness version id to filter trace bundles.",
		},
		limit: { type: "integer", minimum: 1, maximum: 200 },
	},
	required: ["tediId"],
	additionalProperties: false,
};

export const HOME_SURFACE_WORKSPACE_TOOL_SPECS: HomeSurfaceToolSpec[] = [
	{
		name: "list_memory_revisions",
		description: "List recorded organization memory revisions, newest first.",
		inputSchema: zodToToolInputJsonSchema(RecentMemoryRevisionsInputSchema),
		annotations: READ_ONLY,
		rpcEndpoint: "memoryGraph/listRecentRevisions",
	},
	{
		name: "import_memory_bundle",
		description:
			"Import a JSON-lines memory bundle as reviewed revisions in a workspace or tedi, on an owner's or admin's sign-in.",
		inputSchema: zodToToolInputJsonSchema(MemoryImportInputSchema),
		annotations: MUTATING,
		rpcEndpoint: "memoryGraph/importBundle",
	},
	{
		name: "read_turn_context",
		description:
			"Read bounded turn context; skip unavailable or unauthorized sources.",
		inputSchema: zodToToolInputJsonSchema(HookTurnContextInputSchema),
		annotations: READ_ONLY,
		projectionEndpoint: "hooks/readTurnContext",
	},
	{
		name: "read_work_boundary",
		description:
			"Read a selected Work Item and its project and objective boundary.",
		inputSchema: zodToToolInputJsonSchema(HookWorkBoundaryInputSchema),
		annotations: READ_ONLY,
		projectionEndpoint: "hooks/readWorkBoundary",
	},
	{
		name: PLATFORM_CHECK_TOOL.name,
		description:
			"Inspect platform tool wire schemas and confirmation behavior, and read usage-reset counts for the test organization granted to this independent Check.",
		inputSchema: zodToToolInputJsonSchema(PlatformCheckInputSchema),
		annotations: READ_ONLY,
		rpcEndpoint: PLATFORM_CHECK_TOOL.endpoint,
	},
	{
		name: SAVED_GATEWAY_VERIFICATION_TOOL.name,
		description:
			"Probe the saved provider and model granted to this verified agent. Returns the result and the model reference for test Chat.",
		inputSchema: zodToToolInputJsonSchema(verifySavedGatewayInputSchema),
		annotations: MUTATING,
		rpcEndpoint: SAVED_GATEWAY_VERIFICATION_TOOL.endpoint,
	},
	{
		name: "list_kernel_trace_bundles",
		description:
			"List the caller organization's Home Kernel harness trace bundles, newest first. Use this to inspect the subject-keyed evidence that a Home run wrote without borrowing any tedi identity; optionally filter by runId or harnessVersionId.",
		inputSchema: LIST_KERNEL_TRACE_BUNDLES_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "harness/listKernelTraceBundles",
	},
	{
		name: "read_delegated_tedi_traces",
		description:
			"Read a delegated tedi's OWN harness trace bundles for a Home delegation — the tedi-side half of the chain the kernel bundles don't carry (per-step token usage, rationale/artifact ids, bundleUri). Pass the Home run's delegatedTediId as tediId and its childRunId as runId to pull exactly that delegated turn's bundle. Org-guarded to tedis the caller can access.",
		inputSchema: READ_DELEGATED_TEDI_TRACES_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "harness/listTraceBundles",
	},
];
