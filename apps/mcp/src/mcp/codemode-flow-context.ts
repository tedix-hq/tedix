import { type NamespaceGroup } from "@tedix/mcp-shared/compact-types";
import { sanitizeToolName } from "@cloudflare/codemode";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { FlowCallError } from "./codemode-flow-errors";
import { ADMIN_SURFACE_RUN_TOOLS } from "./codemode-flow-surfaces";

export type FlowToolDefinitions = Record<
	string,
	{ description: string; execute: (rawInput: unknown) => Promise<unknown> }
>;

export type FlowContext = {
	namespaceGroups: Map<string, NamespaceGroup>;
	assertAuthorized: (namespace: string, tool: string) => void;
	/** Records the MCP task handle for a started watch; returns its task id. */
	registerWatchTask: (runId: string) => Promise<string | null>;
	call: (
		ns: string,
		tool: string,
		args: Record<string, unknown>,
	) => Promise<unknown>;
	resolveTediNamespace: (
		input: Record<string, unknown>,
		tool: string,
	) => string;
	resolveRunTool: (
		input: Record<string, unknown>,
		tool: string,
	) => { namespace: string; tool: string };
};

export function createFlowContext(
	namespaceGroups: Map<string, NamespaceGroup>,
	assertAuthorized: (namespace: string, tool: string) => void,
	registerWatchTask: (runId: string) => Promise<string | null>,
): FlowContext {
	const call = async (
		ns: string,
		tool: string,
		args: Record<string, unknown>,
	): Promise<unknown> => {
		const fn = namespaceGroups.get(ns)?.fns[tool];
		if (!fn) {
			throw new Error(
				`flow.* needs ${ns}.${tool}, which is not mounted on this gateway — run flow tools on an aggregate surface that includes the skills and tedi namespaces (e.g. the org's *-unified app)`,
			);
		}
		const result = await fn(args);
		// oRPC contract errors cross Code Mode as RESULT VALUES, not throws.
		// Surface them as throws here so a failed record cannot be mistaken for
		// a recorded skill.
		if (isRecord(result)) {
			const code = typeof result.code === "string" ? result.code : undefined;
			const status =
				typeof result.status === "number" ? result.status : undefined;
			if (
				(result.ok === false && typeof result.error === "string") ||
				(code !== undefined &&
					(result.defined === true || (status !== undefined && status >= 400)))
			) {
				const reason = String(result.error ?? result.message ?? code);
				throw new FlowCallError(
					`${ns}.${tool} failed: ${reason}`,
					reason,
					code,
					status,
				);
			}
		}
		return result;
	};

	const resolveTediNamespace = (
		input: Record<string, unknown>,
		tool: string,
	): string => {
		const explicit =
			typeof input.tediSlug === "string" ? input.tediSlug.trim() : "";
		if (explicit) {
			if (!/^[a-z0-9_-]{1,64}$/i.test(explicit)) {
				throw new Error(`flow: invalid tediSlug ${JSON.stringify(explicit)}`);
			}
			const namespace = sanitizeToolName(explicit);
			if (!namespaceGroups.get(namespace)?.fns[tool])
				throw new Error(
					`flow: ${namespace}.${tool} is not mounted on this gateway`,
				);
			return namespace;
		}
		if (namespaceGroups.get("cto")?.fns[tool]) return "cto";
		if (namespaceGroups.get("skills")?.fns[tool]) return "skills";
		const candidates = [...namespaceGroups.entries()]
			.filter(([, group]) => typeof group.fns[tool] === "function")
			.map(([namespace]) => namespace);
		if (candidates.length === 1) return candidates[0]!;
		if (candidates.length === 0) {
			throw new Error(
				`flow.* needs a tedi namespace with ${tool}, but none is mounted on this gateway`,
			);
		}
		throw new Error(
			`flow.* found multiple tedi namespaces with ${tool} (${candidates.join(", ")}); pass tediSlug explicitly`,
		);
	};

	// A run ID can belong to any tedi in the organization. Prefer the
	// organization-scoped procedures when no tedi was selected.
	const resolveRunTool = (
		input: Record<string, unknown>,
		tool: string,
	): { namespace: string; tool: string } => {
		const alias = ADMIN_SURFACE_RUN_TOOLS[tool];
		const selected =
			typeof input.tediSlug === "string" ? input.tediSlug.trim() : "";
		if (!selected && alias && namespaceGroups.get("skills")?.fns[alias])
			return { namespace: "skills", tool: alias };

		// Explicit tedi and admin surfaces keep their existing tool names.
		const explicit = /^[a-z0-9_-]{1,64}$/i.test(selected)
			? sanitizeToolName(selected)
			: "";
		const group = explicit ? namespaceGroups.get(explicit) : undefined;
		if (alias && group && !group.fns[tool] && group.fns[alias])
			return { namespace: explicit, tool: alias };
		return { namespace: resolveTediNamespace(input, tool), tool };
	};

	return {
		namespaceGroups,
		assertAuthorized,
		registerWatchTask,
		call,
		resolveTediNamespace,
		resolveRunTool,
	};
}
