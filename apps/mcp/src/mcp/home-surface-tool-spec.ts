import type { ToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import type {
	NativeProjectionTransportConfig,
	ToolInputJsonSchema,
} from "@tedix/api-contract/schemas/tools";
import type { HomeReadProjection } from "./home-read-projection";

export const READ_ONLY: ToolAnnotations = { readOnlyHint: true };
export const MUTATING: ToolAnnotations = {
	readOnlyHint: false,
	destructiveHint: false,
};
/**
 * Run-terminating writes (e.g. `cancel_home_run`) carry `destructiveHint:true`
 * so the approval gate protects other users' runs. Governance verifies an
 * own-run cancellation before allowing it without another approval.
 */
export const DESTRUCTIVE: ToolAnnotations = {
	readOnlyHint: false,
	destructiveHint: true,
};

export const COMPACT_VIEW_PROPERTY = {
	type: "string",
	enum: ["full", "compact"],
	default: "full",
	description:
		"compact returns the fields terminal clients read, without runtime metadata, and clips long answers and previews.",
};

export const withCompactView = (
	schema: ToolInputJsonSchema,
): ToolInputJsonSchema => ({
	...schema,
	properties: { ...schema.properties, view: COMPACT_VIEW_PROPERTY },
});

export type HomeSurfaceToolSpec = {
	/** Bare Code Mode name. `ask` is also the sole direct Home tool. */
	name: string;
	description: string;
	inputSchema: ToolInputJsonSchema;
	annotations: ToolAnnotations;
	readProjection?: HomeReadProjection;
	/**
	 * A retired name released CLIs still call. The row stays callable, is hidden
	 * from listings and discovery, and always returns the compact view.
	 */
	retiredAliasOf?: string;
	/**
	 * MCP tasks extension (io.modelcontextprotocol/tasks) linkage: tools that
	 * enqueue a Home run set this so the result payload carries
	 * `task: { id: homeRunId, pollWith: "tasks/get" }` (injected by
	 * handler.ts on `_emitTaskLinkage`). Callers that hit short client
	 * timeouts recover the outcome by polling `tasks/get` with that id —
	 * served by `home-task-handlers.ts`.
	 */
	emitTaskLinkage?: boolean;
} & (
	| { rpcEndpoint: string; projectionEndpoint?: never }
	| {
			rpcEndpoint?: never;
			projectionEndpoint: NativeProjectionTransportConfig["endpoint"];
	  }
);
