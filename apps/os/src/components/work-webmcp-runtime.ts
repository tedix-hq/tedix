import type { WebMcpToolExecuteOptions } from "@tedix/webmcp-core/model-context";

type ApiModule = typeof import("@/lib/api");
type OptionsModule = typeof import("@/lib/query-options/work");
export type OsApi = ApiModule["osApi"];

export interface WorkWebMcpRuntime {
	api: ApiModule;
	options: OptionsModule;
	osQuery: (typeof import("@/lib/os-query-options"))["osQuery"];
}

// The API reads window.location at module scope. Load it and the query
// options only at execute time so Work components remain importable in Node.
let runtime: Promise<WorkWebMcpRuntime> | null = null;
export const loadRuntime = (): Promise<WorkWebMcpRuntime> =>
	(runtime ??= Promise.all([
		import("@/lib/api"),
		import("@/lib/query-options/work"),
		import("@/lib/os-query-options"),
	]).then(([api, options, { osQuery }]) => ({ api, options, osQuery })));

export const clientOptions = (options?: WebMcpToolExecuteOptions) =>
	options?.signal ? ([{ signal: options.signal }] as const) : ([] as const);

export function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function workItemDeepLink(id: string): string {
	return `/work/items/${id}`;
}
