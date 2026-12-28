import { readCodeModeResultPage } from "@tedix/tedi-codemode-core/bounded-result";
import { namespaceGovernanceFor } from "@tedix/mcp-shared/namespace-governance";
import { type ServerContext } from "./server-context";
import {
	codeModeResultHandleUnavailableMessage,
	codeModeResultOwner,
	createCodeModeResultStore,
} from "./codemode-result-store";
import { resolveCodeModeResultBudget } from "./codemode-results";
import { nearestCatalogNamespaces } from "./codemode-catalog-hints";
import {
	getSkillDiscoveryRows,
	resolveSkillTools,
} from "./codemode-skill-discovery";
import type { buildDiscoveryDescribe } from "./codemode-discovery-describe";
import type { Catalog, MountedCatalog } from "./codemode-mounted-catalog";
import { asRecord } from "@tedix/api-contract/utils/is-record";

function namespaceTools(catalog: Catalog, namespace: string) {
	return Object.hasOwn(catalog, namespace) ? catalog[namespace] : undefined;
}

export function buildNamespaceListing(
	serverCtx: ServerContext,
	{ catalog, quarantinedByNamespace }: MountedCatalog,
	namespaces: string[],
) {
	return {
		description:
			"List namespaces. Pass { countsOnly: true } for a map from namespace to tool count. The default returns an object per namespace with tools, governance and any quarantinedTools. Add includeTools or includeSkillCoverage for inventory details.",
		execute: async (input: unknown) => {
			const options = asRecord(input);
			const listed = [
				...namespaces,
				...[...quarantinedByNamespace.keys()].filter(
					(ns) => !namespaces.includes(ns),
				),
			];
			if (options?.countsOnly === true) {
				return Object.fromEntries(
					listed.map((ns) => [
						ns,
						Object.keys(namespaceTools(catalog, ns) ?? {}).length,
					]),
				);
			}
			const includeTools =
				options?.includeTools === true || options?.includeToolNames === true;
			const coveredCallables = new Set<string>();
			const includeSkillCoverage = options?.includeSkillCoverage === true;
			if (includeSkillCoverage) {
				for (const row of await getSkillDiscoveryRows(serverCtx)) {
					for (const entry of resolveSkillTools(catalog, row.toolRefs)
						.entries) {
						coveredCallables.add(entry.callable);
					}
				}
			}
			const skillCoverage = (ns: string) => {
				const tools = Object.values(namespaceTools(catalog, ns) ?? {});
				const uncovered = tools.filter(
					(entry) => !coveredCallables.has(entry.callable),
				);
				return {
					coveredTools: tools.length - uncovered.length,
					uncoveredTools: uncovered.map((entry) => entry.tool),
				};
			};
			return Object.fromEntries(
				listed.map((ns) => {
					const toolNames = Object.keys(namespaceTools(catalog, ns) ?? {});
					return [
						ns,
						{
							tools: toolNames.length,
							governance: namespaceGovernanceFor(ns),
							...(includeTools ? { toolNames } : {}),
							...(quarantinedByNamespace.has(ns)
								? { quarantinedTools: quarantinedByNamespace.get(ns) }
								: {}),
							...(includeSkillCoverage
								? { skillCoverage: skillCoverage(ns) }
								: {}),
						},
					];
				}),
			);
		},
	};
}

export function buildResultReader(serverCtx: ServerContext) {
	return {
		description:
			'Page a stored over-budget result by the handle from a { __tedix_result_handle: true } envelope. path selects a nested value (e.g. "messages[0].content"); offset/limit page the selected value\'s compact JSON text. Returns { value, complete: true } when the selection fits in one page, otherwise { text, nextOffset } slices to concatenate and parse. Handles resolve only for the caller that produced them and expire; an unknown handle throws.',
		execute: async (input: unknown) => {
			const record = asRecord(input);
			const handle = record?.handle ?? input;
			if (typeof handle !== "string" || handle.length === 0) {
				throw new Error(
					"discover.read_result requires { handle } from a __tedix_result_handle envelope",
				);
			}
			const store = createCodeModeResultStore(
				serverCtx.env,
				codeModeResultOwner(serverCtx),
			);
			const serialized = store ? await store.get(handle) : null;
			if (serialized === null) {
				throw new Error(codeModeResultHandleUnavailableMessage(handle));
			}
			return readCodeModeResultPage(
				handle,
				serialized,
				{
					...(typeof record?.path === "string" ? { path: record.path } : {}),
					...(typeof record?.offset === "number"
						? { offset: record.offset }
						: {}),
					...(typeof record?.limit === "number" ? { limit: record.limit } : {}),
				},
				resolveCodeModeResultBudget(serverCtx),
			);
		},
	};
}

export function buildFilesystemTools(
	catalog: Catalog,
	namespaces: string[],
	describeTool: ReturnType<typeof buildDiscoveryDescribe>,
) {
	// Filesystem-style views over the same per-request catalog: ls walks
	// namespaces then tools, read returns one tool's definition by path.
	const firstLine = (text: string): string => {
		const line = text.split("\n")[0]?.trim() ?? "";
		return line.length > 160 ? `${line.slice(0, 157)}...` : line;
	};
	const lsTool = {
		description:
			'List the catalog like directories. discover.ls() or discover.ls("/") lists namespaces with tool counts; discover.ls("work") (or "/work") lists that namespace\'s tools with one-line descriptions. Returns { path, entries: [{ name, kind: "namespace" | "tool", path, tools?, callable?, description? }], total }: namespace entries carry tools (the tool count); tool entries carry callable and description; total is the number of entries before limit/offset. Entries do not report authorization: use discover.search for authorized and missingScopes. Optional { path, limit, offset }.',
		execute: async (input: unknown) => {
			const record = asRecord(input);
			const raw =
				typeof input === "string"
					? input
					: typeof record?.path === "string"
						? record.path
						: "";
			const path = raw.replace(/^\/+|\/+$/g, "");
			const limit =
				typeof record?.limit === "number" && record.limit > 0
					? Math.min(Math.floor(record.limit), 500)
					: 200;
			const offset =
				typeof record?.offset === "number" && record.offset > 0
					? Math.floor(record.offset)
					: 0;
			if (!path) {
				const all = namespaces.map((ns) => ({
					name: ns,
					kind: "namespace" as const,
					path: ns,
					tools: Object.keys(namespaceTools(catalog, ns) ?? {}).length,
				}));
				return {
					path: "",
					entries: all.slice(offset, offset + limit),
					total: all.length,
				};
			}
			if (path.includes("/")) {
				throw new Error(
					`discover.ls takes a namespace path like "work", received ${JSON.stringify(raw)}. Use discover.read("namespace/tool") for one tool.`,
				);
			}
			const tools = namespaceTools(catalog, path);
			if (!tools) {
				throw new Error(
					`Unknown namespace ${JSON.stringify(path)}. Nearest namespaces: ${
						nearestCatalogNamespaces(path, catalog)
							.map((entry) => entry.namespace)
							.join(", ") || "none"
					}. discover.ls() lists all namespaces.`,
				);
			}
			const all = Object.entries(tools).map(([name, entry]) => ({
				name,
				kind: "tool" as const,
				path: `${path}/${name}`,
				callable: entry.callable,
				description: firstLine(String(entry.description ?? "")),
			}));
			return {
				path,
				entries: all.slice(offset, offset + limit),
				total: all.length,
			};
		},
	};
	const readTool = {
		description:
			'Read one tool by path: discover.read("work/list_work_items") (a leading "/" or the dotted "work.list_work_items" also work). Returns the same definition as discover.describe, including parameters, description and annotations; pass { path, includeOutputSchema: true } for the return shape or { path, format: "ts" } for a typed declaration. A namespace path is an error: use discover.ls(path).',
		execute: async (input: unknown) => {
			const record = asRecord(input);
			const raw =
				typeof input === "string"
					? input
					: typeof record?.path === "string"
						? record.path
						: "";
			const trimmed = raw.replace(/^\/+|\/+$/g, "");
			const slash = trimmed.indexOf("/");
			const callable =
				slash > 0
					? `${trimmed.slice(0, slash)}.${trimmed.slice(slash + 1)}`
					: trimmed;
			if (!callable.includes(".")) {
				throw new Error(
					`discover.read requires a tool path like "work/list_work_items", received ${JSON.stringify(raw)}. Use discover.ls(${JSON.stringify(trimmed)}) to list a namespace.`,
				);
			}
			const { path: _path, ...rest } = record ?? {};
			return describeTool.execute({ ...rest, callable });
		},
	};
	return { ls: lsTool, read: readTool };
}
