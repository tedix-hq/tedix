import { withFieldSelectionSchema } from "@tedix/api-contract/utils/tool-field-selection-schema";
import { withConnectorAccountSchema } from "./connector-account";
import { type ServerContext } from "./server-context";
import { toolRequiresEmbeddedSession } from "./embedded-host-delegation";
import { cachedCatalogProjection } from "./catalog-projection";
import {
	CONNECT_PLATFORM_NAMESPACE,
	connectPlatformMounts,
} from "./codemode-connect-platform";
import {
	type CatalogToolEntry,
	SHARED_CATALOG_PROJECTION,
	callerTediNamespace,
	createCatalogToolEntry,
	humanizeWeakDescription,
	schemaFreshnessFromTool,
	splitCallable,
} from "./codemode-catalog-entries";
import { createNativeDescriptorLookup } from "./registration/bootstrap";
import { getToolPaymentPolicy } from "./payments-policy";
import { withDestructiveApprovalSchema } from "./destructive-approval-schema";
import { resolveWireAnnotations } from "./tool-registration-policy";
import { toolApprovalMetadata } from "./tool-risk-policy";
import {
	PLATFORM_NAMESPACE_MERGES,
	platformRouterRoot,
} from "@tedix/api-contract/utils/platform-namespaces";
import {
	CALLER_CATALOG_PROPERTIES,
	CALLER_CATALOG_STATE,
	type CallerCatalogEntry,
	type CallerCatalogState,
	catalogToolRows,
	currentCatalogOrganizationId,
	needsPlatformOperatorScope,
} from "./codemode-catalog-authorization";

export type Catalog = Record<string, Record<string, CatalogToolEntry>>;

export type CatalogMountContext = Pick<
	ServerContext,
	| "env"
	| "app"
	| "appSlug"
	| "appMetadata"
	| "connectionAppSlug"
	| "callerIdentity"
	| "loadedTools"
	| "requestMeta"
>;

export function buildMountedCatalog(
	serverCtx: CatalogMountContext,
	namespaceOverrides: Record<string, string> | undefined,
	collisionKeys: ReadonlySet<string>,
) {
	const catalog: Catalog = {};
	const platformMounts = connectPlatformMounts(serverCtx);
	const platformAliases = new Map<string, Record<string, CatalogToolEntry>>();
	// Old names still reachable by exact search, describe and call; never listed.
	const retiredAliases = new Map<string, Record<string, CatalogToolEntry>>();
	const platformCatalogs = new Map<string, Record<string, CatalogToolEntry>>();
	const catalogBuiltAt = new Date().toISOString();
	const describeNativeTool = createNativeDescriptorLookup(serverCtx);
	const policyHidden = new Map<string, string>();
	// A quarantined collision is withheld from every owner; say so where callers
	// look, instead of only in a log line.
	const quarantinedByNamespace = new Map<string, string[]>();
	for (const ownerKey of collisionKeys) {
		const dot = ownerKey.indexOf(".");
		const ns = ownerKey.slice(0, dot);
		if (platformMounts?.byNamespace.has(ns)) continue;
		quarantinedByNamespace.set(ns, [
			...(quarantinedByNamespace.get(ns) ?? []),
			ownerKey.slice(dot + 1),
		]);
	}
	const preferredTediNamespace = callerTediNamespace(
		serverCtx,
		namespaceOverrides,
	);
	// Connect mounts several organizations; each mounted tool records its own.
	const namespaceOrganizations = new Map<string, string>();
	// Namespaces of Tedix's own tools, as opposed to connected apps.
	const platformNamespaces = new Set<string>([CONNECT_PLATFORM_NAMESPACE]);

	for (const {
		toolId,
		tool,
		namespace: ns,
		safeName,
		ownerKey,
		toolOrganizationId,
		platformAlias,
		policyHidden: hidden,
		retiredAlias,
	} of catalogToolRows(
		serverCtx,
		namespaceOverrides,
		collisionKeys,
		platformMounts,
	)) {
		if (hidden) {
			policyHidden.set(
				ownerKey,
				typeof tool.config?._aggregateTediSlug === "string"
					? tool.config._aggregateTediSlug
					: ns,
			);
			continue;
		}
		const callerState: CallerCatalogState = {
			serverCtx,
			tool,
			namespace: ns,
			describeNativeTool,
		};
		if (needsPlatformOperatorScope(callerState)) continue;
		if (typeof toolOrganizationId === "string" && toolOrganizationId) {
			namespaceOrganizations.set(ns, toolOrganizationId);
		}
		if (platformRouterRoot(tool)) platformNamespaces.add(ns);
		const projection = cachedCatalogProjection(tool, ns, safeName, () => {
			const paymentPolicy = getToolPaymentPolicy(tool);
			// Declared write capability folded onto the catalog's annotations, so
			// discover.search results classify the same way a raw tools/list entry
			// does (the Kernel write planner consumes both shapes).
			const wireAnnotations = resolveWireAnnotations(tool);
			const paymentDescription = paymentPolicy
				? `\n\nPaid tool: ${paymentPolicy.amount} ${paymentPolicy.currency ?? "USDC"} on ${paymentPolicy.network}. If this call returns payment requirements, return that object directly from code; retry the outer code tool with _meta["x402/payment"] or the code tool's top-level payment argument.`
				: "";
			return {
				...createCatalogToolEntry(ns, safeName, {
					name: tool.title ?? toolId,
					description: `${humanizeWeakDescription(tool.description, safeName)}${paymentDescription}`,
					parameters: withFieldSelectionSchema(
						withConnectorAccountSchema(
							tool,
							withDestructiveApprovalSchema(tool, wireAnnotations),
						),
					),
					annotations: wireAnnotations,
					_meta: toolApprovalMetadata(
						tool,
						serverCtx.env?.ENVIRONMENT === "development",
					),
					outputSchema: tool.outputSchema as
						| Record<string, unknown>
						| null
						| undefined,
					schemaFreshness: schemaFreshnessFromTool(tool),
				}),
				wire: { name: tool.toolId },
			};
		});
		const requiresEmbeddedSession =
			!serverCtx.requestMeta?.["tedix/embedded-session"] &&
			toolRequiresEmbeddedSession({
				config: tool.config,
				appMetadata: serverCtx.appMetadata as Record<string, unknown> | null,
				appOrganizationId: serverCtx.app?.organizationId,
				callerOrganizationId: serverCtx.callerIdentity?.organizationId,
			});
		const primaryEntry = {
			...projection,
			...(requiresEmbeddedSession
				? { requiresEmbeddedSession: true as const }
				: {}),
			...(typeof toolOrganizationId === "string" && toolOrganizationId
				? { organization: toolOrganizationId }
				: {}),
		};
		Object.defineProperties(primaryEntry, CALLER_CATALOG_PROPERTIES);
		Object.defineProperty(primaryEntry, CALLER_CATALOG_STATE, {
			value: callerState,
		});
		Object.defineProperty(primaryEntry, SHARED_CATALOG_PROJECTION, {
			value: projection,
		});
		if (platformAlias) {
			const aliases =
				platformAliases.get(ns) ??
				(Object.create(null) as Record<string, CatalogToolEntry>);
			aliases[safeName] = primaryEntry;
			platformAliases.set(ns, aliases);
		} else if (retiredAlias) {
			const aliases =
				retiredAliases.get(ns) ??
				(Object.create(null) as Record<string, CatalogToolEntry>);
			aliases[safeName] = primaryEntry;
			retiredAliases.set(ns, aliases);
		} else {
			(catalog[ns] ??= {})[safeName] = primaryEntry;
		}
	}
	const defaultOrganization =
		serverCtx.callerIdentity?.connectDefaultOrganization;
	const skillOrganizationId = currentCatalogOrganizationId(serverCtx);
	const currentOrganizationId =
		defaultOrganization?.organizationId ?? skillOrganizationId;
	const aliasesFor = (organization: string) => {
		const mount = [...(platformMounts?.byNamespace ?? [])].find(
			([, id]) => id === organization,
		)?.[0];
		return mount ? platformAliases.get(mount) : undefined;
	};
	const canonicalPlatformEntry = (alias: CatalogToolEntry) => {
		const { native: _native, ...descriptors } =
			Object.getOwnPropertyDescriptors(alias);
		return Object.defineProperties({} as CatalogToolEntry, {
			...descriptors,
			callable: {
				value: `${CONNECT_PLATFORM_NAMESPACE}.${alias.tool}`,
				enumerable: true,
			},
			namespace: { value: CONNECT_PLATFORM_NAMESPACE, enumerable: true },
		});
	};
	const platformCatalogFor = (organization: string) => {
		const entries = platformCatalogs.get(organization);
		if (entries) return entries;
		const aliases = aliasesFor(organization);
		if (!aliases) return {};
		const scoped = Object.fromEntries(
			Object.entries(aliases).map(([name, alias]) => [
				name,
				canonicalPlatformEntry(alias),
			]),
		);
		platformCatalogs.set(organization, scoped);
		return scoped;
	};
	if (platformAliases.size) {
		const rows = Object.create(null) as Record<string, CatalogToolEntry>;
		const order = new Set([
			currentOrganizationId,
			...(platformMounts?.byNamespace.values() ?? []),
		]);
		for (const organization of order) {
			if (!organization) continue;
			for (const [name, alias] of Object.entries(
				aliasesFor(organization) ?? {},
			))
				rows[name] ??= canonicalPlatformEntry(alias);
		}
		catalog[CONNECT_PLATFORM_NAMESPACE] = rows;
		if (currentOrganizationId && aliasesFor(currentOrganizationId)) {
			namespaceOrganizations.set(
				CONNECT_PLATFORM_NAMESPACE,
				currentOrganizationId,
			);
		}
	}
	// Released CLIs and stored programs still name retired platform namespaces
	// (`dispatcher.get_runner_policy`). Their rows are the product noun's rows
	// from that router, labeled with the old callable so exact-match checks hold.
	const legacyCatalogs = new Map<
		string,
		Record<string, CatalogToolEntry> | undefined
	>();
	const legacyCatalogFor = (root: string) => {
		if (catalog[root] || !Object.hasOwn(PLATFORM_NAMESPACE_MERGES, root))
			return undefined;
		if (legacyCatalogs.has(root)) return legacyCatalogs.get(root);
		const rows = Object.create(null) as Record<string, CatalogToolEntry>;
		for (const [name, entry] of Object.entries(
			catalog[PLATFORM_NAMESPACE_MERGES[root]!] ?? {},
		)) {
			const tool = (entry as Partial<CallerCatalogEntry>)[CALLER_CATALOG_STATE]
				?.tool;
			if (!tool || platformRouterRoot(tool) !== root) continue;
			rows[name] = Object.defineProperties({} as CatalogToolEntry, {
				...Object.getOwnPropertyDescriptors(entry),
				callable: { value: `${root}.${name}`, enumerable: true },
				namespace: { value: root, enumerable: true },
			});
		}
		const legacy = Object.keys(rows).length > 0 ? rows : undefined;
		legacyCatalogs.set(root, legacy);
		return legacy;
	};
	const entryFor = (callable: string, organization?: unknown) => {
		const { namespace, tool } = splitCallable(callable);
		if (
			platformAliases.size &&
			namespace === CONNECT_PLATFORM_NAMESPACE &&
			typeof organization === "string"
		) {
			const visible = catalog[namespace]?.[tool];
			if (visible?.organization === organization) return visible;
			const alias = aliasesFor(organization)?.[tool];
			return alias ? canonicalPlatformEntry(alias) : undefined;
		}
		return (
			catalog[namespace]?.[tool] ??
			platformAliases.get(namespace)?.[tool] ??
			retiredAliases.get(namespace)?.[tool] ??
			legacyCatalogFor(namespace)?.[tool]
		);
	};
	return {
		catalog,
		catalogBuiltAt,
		platformMounts,
		platformAliases,
		retiredAliases,
		legacyCatalogFor,
		policyHidden,
		quarantinedByNamespace,
		preferredTediNamespace,
		namespaceOrganizations,
		platformNamespaces,
		defaultOrganization,
		skillOrganizationId,
		currentOrganizationId,
		aliasesFor,
		platformCatalogFor,
		entryFor,
	};
}

export type MountedCatalog = ReturnType<typeof buildMountedCatalog>;
