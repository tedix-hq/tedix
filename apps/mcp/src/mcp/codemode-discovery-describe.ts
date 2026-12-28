import { ownerToolDispatchHash } from "./owner-tool-approval";
import { isDiscoveryShardTool } from "../aggregate-discovery-shard-build";
import { withFieldSelectionSchema } from "@tedix/api-contract/utils/tool-field-selection-schema";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { projectCatalogMeta } from "@tedix/mcp-shared/catalog-projection";
import {
	buildToolDeclaration,
	resultTypeFromSchema,
} from "@tedix/mcp-shared/compact-types";
import { withConnectorAccountSchema } from "./connector-account";
import { type ServerContext } from "./server-context";
import { tenantProfileDiscoveryPotential } from "./tenant-profile-candidate";
import { CONNECT_PLATFORM_NAMESPACE } from "./codemode-connect-platform";
import type { CodeModeExecutionRefs } from "./codemode-execution";
import {
	type CatalogToolEntry,
	splitCallable,
} from "./codemode-catalog-entries";
import {
	editDistance,
	nearestCatalogNamespaces,
} from "./codemode-catalog-hints";
import { normalizeSearchTerms } from "./codemode-catalog-query";
import { namedAppBonus, scoreCatalogSearch } from "./codemode-catalog-search";
import {
	CALLER_CATALOG_STATE,
	type CallerCatalogEntry,
} from "./codemode-catalog-authorization";
import type { MountedCatalog } from "./codemode-mounted-catalog";
import { recordFrom } from "./codemode-ui-records";
import { withDestructiveApprovalSchema } from "./destructive-approval-schema";
import { resolveWireAnnotations } from "./tool-registration-policy";

const MAX_CALLABLE_LENGTH = 256;

export type DiscoveryAnnotations = ReturnType<typeof buildDiscoveryAnnotations>;

export function buildDiscoveryAnnotations(
	serverCtx: ServerContext,
	{ entryFor }: MountedCatalog,
) {
	const annotateConditionalAccess = async (row: unknown) => {
		if (
			!isRecord(row) ||
			row.authorized !== false ||
			typeof row.callable !== "string"
		)
			return;
		const entry = entryFor(row.callable, row.organization);
		const wire = entry?.wire?.name;
		const tool = wire ? serverCtx.loadedTools.get(wire) : undefined;
		if (!tool || !(await tenantProfileDiscoveryPotential(serverCtx, tool)))
			return;
		row.authorized = true;
		row.requiredScopes = ["connections.execute"];
		delete row.missingScopes;
		row.authorizationCondition =
			"The organization's policy is checked against each call and its connected account.";
	};
	const annotateDiscovery = async <T extends { results: unknown[] }>(
		result: T,
		includeParameters: boolean,
		includeOutputSchema: boolean,
	): Promise<T> => {
		// Resolve page rows sequentially so schema requests cannot fan out to
		// every organization graph before pagination.
		const kernel = serverCtx.callerIdentity?.kernel === true;
		if (includeParameters || includeOutputSchema || kernel) {
			for (const row of result.results) {
				if (!isRecord(row) || typeof row.callable !== "string") continue;
				const entry = entryFor(row.callable, row.organization) as
					| CallerCatalogEntry
					| undefined;
				const tool = entry?.[CALLER_CATALOG_STATE]?.tool;
				if (!tool) continue;
				// A gateway mount can change names. Match its dispatch configuration
				// without exposing the upstream URL or trusting tool-supplied metadata.
				const replay =
					kernel &&
					isRecord(row.wire) &&
					tool.config?.transport === "mcp" &&
					tool.config.mcpToolName;
				if (!includeParameters && !includeOutputSchema && !replay) continue;
				let resolved = tool;
				if (isDiscoveryShardTool(tool.config)) {
					if (!serverCtx.loadDiscoveryTool)
						throw new Error("Discovery schema loader is unavailable");
					const full = await serverCtx.loadDiscoveryTool(tool);
					resolved = full;
					if (includeParameters) {
						row.parameters = withFieldSelectionSchema(
							withConnectorAccountSchema(
								full,
								withDestructiveApprovalSchema(
									full,
									resolveWireAnnotations(full),
								),
							),
						);
					}
					if (includeOutputSchema && full.outputSchema)
						row.outputSchema = full.outputSchema;
				}
				if (replay) {
					row.wire = {
						...(row.wire as object),
						dispatchHash: await ownerToolDispatchHash(serverCtx, resolved),
					};
				}
			}
		}
		await Promise.all(
			result.results.flatMap((row) => [
				annotateConditionalAccess(row),
				...(isRecord(row) && Array.isArray(row.tools)
					? row.tools.map(annotateConditionalAccess)
					: []),
			]),
		);
		return result;
	};
	return { annotateDiscovery };
}

/**
 * Top-level keys of a tool's result envelope, derived from its declared
 * outputSchema. A cold agent otherwise burns a call guessing the wrapper (e.g.
 * trying `items`/`rows` against a `{ data, pagination }` envelope). Names
 * only: the shapes stay behind includeOutputSchema, so this costs a few
 * tokens on the one entry a caller already asked to describe.
 */
function resultEnvelopeKeys(meta: CatalogToolEntry): string[] | undefined {
	const outputSchema = meta.outputSchema;
	if (!isRecord(outputSchema)) return undefined;
	const properties = outputSchema.properties;
	if (!isRecord(properties)) return undefined;
	const keys = Object.keys(properties);
	return keys.length > 0 ? keys.slice(0, 24) : undefined;
}

export function buildDiscoveryDescribe(
	serverCtx: ServerContext,
	{ catalog, platformMounts, policyHidden, entryFor }: MountedCatalog,
	{ annotateDiscovery }: DiscoveryAnnotations,
	executionRefs?: CodeModeExecutionRefs,
) {
	return {
		description:
			'Fetch ONE tool\'s full definition — exact JSON Schema parameters, description, annotations, schemaFreshness; outputSchema only with includeOutputSchema: true — by its exact callable (e.g. { callable: "work.list_work_items" }). This is the cheap second step after a compact search: one small result instead of schema-bearing search pages. `resultType` gives the TypeScript result shape; outputSchemaProvenance="inferred" means advisory, sampled rather than declared. `resultEnvelopeKeys` names the top-level keys the result is wrapped in (e.g. ["data","pagination"]) so you do not have to guess the envelope. Pass format: "ts" for { callable, format, declaration, authorized, missingScopes? }: a TypeScript declaration (JSDoc, interface Input, type Output) instead of JSON. Throws a current-catalog diagnostic when the callable is not exposed; re-run discover.search to correct the name.',
		execute: async (input: unknown) => {
			if (executionRefs) {
				executionRefs.discoverCalls += 1;
				executionRefs.discoverParameterRequests += 1;
			}
			const record = recordFrom(input);
			const callable =
				typeof input === "string"
					? input
					: typeof record?.callable === "string"
						? record.callable
						: "";
			if (callable.length > MAX_CALLABLE_LENGTH)
				throw new Error(
					`discover.describe requires an exact namespace.tool callable, received ${callable.length} characters (maximum ${MAX_CALLABLE_LENGTH}). Search by short name with discover.search and pass the returned callable.`,
				);
			const dot = callable.indexOf(".");
			if (dot <= 0 || dot === callable.length - 1) {
				const search =
					dot > 0
						? { namespace: callable.slice(0, dot) }
						: {
								query: callable.slice(dot === 0 ? 1 : 0).trim() || "tool name",
							};
				throw new Error(
					`discover.describe needs both a namespace and a tool name. Use discover.search(${JSON.stringify({ ...search, limit: 3 })}) and pass the returned callable to discover.describe.`,
				);
			}
			const ns = callable.slice(0, dot);
			const tool = callable.slice(dot + 1);
			const organization =
				ns === CONNECT_PLATFORM_NAMESPACE &&
				platformMounts &&
				Object.hasOwn(record ?? {}, "organization")
					? platformMounts.resolve(record?.organization).organization
					: undefined;
			const meta = entryFor(callable, organization);
			if (!meta) {
				if (policyHidden.has(callable)) {
					throw new Error(
						`Callable ${JSON.stringify(callable)} exists but is hidden by this connection's no-funds payment policy (${serverCtx.connectionAppSlug ?? serverCtx.appSlug}). Use a payment-enabled connection for ${policyHidden.get(callable)} with the required tool scopes. Additional OAuth grants on Connect cannot lift this connection policy.`,
					);
				}
				const terms = normalizeSearchTerms(tool);
				const candidates = Object.entries(
					catalog[ns] ? { [ns]: catalog[ns] } : catalog,
				)
					.flatMap(([namespace, tools]) => {
						const appBonus = namedAppBonus(terms, namespace, tools);
						return Object.entries(tools).map(([name, entry]) => ({
							callable: entry.callable,
							score:
								scoreCatalogSearch(
									terms,
									namespace,
									name,
									entry,
									true,
									false,
									appBonus,
								)?.score ?? 0,
							distance: editDistance(tool, name),
						}));
					})
					.sort(
						(a, b) =>
							b.score - a.score ||
							a.distance - b.distance ||
							a.callable.localeCompare(b.callable),
					)
					.slice(0, 3);
				throw new Error(
					`Callable ${JSON.stringify(callable)} is not exposed in the current gateway catalog. ${
						catalog[ns]
							? `Namespace ${JSON.stringify(ns)} is valid.`
							: `Nearest namespaces: ${
									nearestCatalogNamespaces(ns, catalog)
										.map((entry) => entry.namespace)
										.join(", ") || "none"
								}.`
					} Closest tool callables: ${candidates.map((entry) => entry.callable).join(", ") || "none"}. Use discover.search({ query: ${JSON.stringify(tool)}, limit: 3 }) on this gateway.`,
				);
			}
			const format = record?.format ?? "json";
			if (format !== "json" && format !== "ts")
				throw new Error(
					`discover.describe format must be "json" or "ts", received ${JSON.stringify(format)}`,
				);
			// The declaration renders the output type, so ts loads it.
			const includeOutputSchema =
				format === "ts" || record?.includeOutputSchema === true;
			const gatewayIndexTool = (meta as CallerCatalogEntry)[
				CALLER_CATALOG_STATE
			]?.tool.gatewayIndexSource;
			const described = projectCatalogMeta(
				meta,
				true,
				includeOutputSchema,
				true,
			);
			await annotateDiscovery(
				{ results: [described] },
				true,
				includeOutputSchema || !!gatewayIndexTool,
			);
			if (!isRecord(described)) return described;
			if (format === "ts") {
				const outputSchema = described.outputSchema ?? meta.outputSchema;
				const authorized = described.authorized !== false;
				const missingScopes = Array.isArray(described.missingScopes)
					? described.missingScopes.filter(
							(scope): scope is string => typeof scope === "string",
						)
					: [];
				const target = splitCallable(meta.callable);
				return {
					callable: meta.callable,
					format: "ts",
					declaration: buildToolDeclaration({
						namespace: target.namespace,
						tool: target.tool,
						description:
							typeof described.description === "string"
								? described.description
								: undefined,
						inputSchema: described.parameters,
						outputSchema,
						outputInferred:
							isRecord(outputSchema) &&
							outputSchema["x-tedix-provenance"] === "inferred",
						...(authorized ? {} : { missingScopes }),
					}),
					authorized,
					...(authorized ? {} : { missingScopes }),
				};
			}
			// A gateway index row loads its result shape with its input. Use it
			// for the summary even when the caller did not ask for raw JSON Schema.
			const outputSchema = gatewayIndexTool
				? (described.outputSchema as CatalogToolEntry["outputSchema"])
				: meta.outputSchema;
			const envelopeKeys = resultEnvelopeKeys({ ...meta, outputSchema });
			if (!includeOutputSchema) delete described.outputSchema;
			return {
				...described,
				...(envelopeKeys ? { resultEnvelopeKeys: envelopeKeys } : {}),
				resultType: resultTypeFromSchema(outputSchema),
				...(outputSchema
					? {
							outputSchemaProvenance:
								outputSchema["x-tedix-provenance"] === "inferred"
									? "inferred"
									: "declared",
						}
					: {}),
			};
		},
	};
}
