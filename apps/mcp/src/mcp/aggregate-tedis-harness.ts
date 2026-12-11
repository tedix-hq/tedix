// Harness version, trace-bundle, eval, and promotion tool specs.
import { harnessContract } from "@tedix/api-contract/contracts/harness";
import type { ToolInputJsonSchema } from "@tedix/api-contract/schemas/tools";
import { procedureInputSchema } from "@tedix/api-contract/utils/procedure-schemas";
import { zodToToolInputJsonSchema } from "@tedix/api-contract/utils/tool-json-schema";
import {
	MUTATING,
	READ_ONLY,
	type TediToolSpec,
	withoutTediId,
} from "./aggregate-tedis-shared";

const HARNESS_VERSIONS_SCHEMA: ToolInputJsonSchema = (() => {
	const schema = zodToToolInputJsonSchema(
		procedureInputSchema(harnessContract.listHarnessVersions),
	);
	return withoutTediId(schema);
})();

const HARNESS_TRACE_BUNDLE_SCHEMA: ToolInputJsonSchema = (() => {
	const schema = zodToToolInputJsonSchema(
		procedureInputSchema(harnessContract.listTraceBundles),
	);
	return withoutTediId(schema);
})();

const HARNESS_EVAL_RUNS_SCHEMA: ToolInputJsonSchema = (() => {
	const schema = zodToToolInputJsonSchema(
		procedureInputSchema(harnessContract.listEvalRuns),
	);
	return withoutTediId(schema);
})();

const HARNESS_COMPARE_SCHEMA: ToolInputJsonSchema = (() => {
	const schema = zodToToolInputJsonSchema(
		procedureInputSchema(harnessContract.compareHarnessVersions),
	);
	return withoutTediId(schema);
})();

const HARNESS_PROMOTE_SCHEMA: ToolInputJsonSchema = zodToToolInputJsonSchema(
	procedureInputSchema(harnessContract.promoteHarnessVersion),
);

export const HARNESS_TOOLS: TediToolSpec[] = [
	{
		name: "get_active_harness_version",
		remoteName: "get_active_harness_version",
		description: "Get this tedi's active harness version, if one is set.",
		inputSchema: withoutTediId(
			zodToToolInputJsonSchema(
				procedureInputSchema(harnessContract.getActiveHarnessVersion),
			),
		),
		annotations: READ_ONLY,
		rpcEndpoint: "harness/getActiveHarnessVersion",
	},
	{
		name: "list_harness_versions",
		remoteName: "list_harness_versions",
		description:
			"List this tedi's harness versions, optionally filtered by promotion status or runtime kind.",
		inputSchema: HARNESS_VERSIONS_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "harness/listHarnessVersions",
	},
	{
		name: "list_harness_trace_bundles",
		remoteName: "list_harness_trace_bundles",
		description:
			"List this tedi's trace bundles by bundle ID, run ID, or harness version for replay and certification evidence.",
		inputSchema: HARNESS_TRACE_BUNDLE_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "harness/listTraceBundles",
	},
	{
		name: "list_harness_eval_runs",
		remoteName: "list_harness_eval_runs",
		description:
			"List grouped harness eval runs for this tedi and harness version.",
		inputSchema: HARNESS_EVAL_RUNS_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "harness/listEvalRuns",
	},
	{
		name: "compare_harness_versions",
		remoteName: "compare_harness_versions",
		description:
			"Compare a candidate harness version against the active version or an explicit base version.",
		inputSchema: HARNESS_COMPARE_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "harness/compareHarnessVersions",
	},
	{
		name: "promote_harness_version",
		remoteName: "promote_harness_version",
		description:
			"Advance a harness version through the eval-gated promotion ladder.",
		inputSchema: HARNESS_PROMOTE_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "harness/promoteHarnessVersion",
		includeTediIdParam: false,
	},
];
