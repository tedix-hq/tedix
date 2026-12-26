import { PLATFORM_ADMIN_NAMESPACE } from "@tedix/api-contract/utils/platform-namespaces";
import { AggregateAppEntry } from "./aggregate-types";
import {
	aggregateAppNamespaceCandidates,
	aggregateTediNamespace,
	isOrganizationMountNamespace,
} from "./mcp/aggregate-namespaces";
import type { AggregateTediEntry } from "./mcp/aggregate-tedis";
import {
	PLATFORM_OPERATOR_ADMIN_APP_SLUG,
	PLATFORM_OPERATOR_CODE_MODE_NAMESPACES,
} from "./mcp/platform-operator-aggregation";

/**
 * Aggregate namespaces a direct (non-`code`) tools/call needs, or null for the
 * full catalog. A root-app API (rpc) tool needs none; the native catalog
 * search/describe tools need only the namespace they name; a prefixed aggregate
 * tool (`ns__tool`) needs its own namespace. An unknown unprefixed name cannot
 * identify an aggregate tool, so it needs no aggregate catalog.
 */
export function directToolCallNamespaces(
	toolName: string | undefined,
	args: Record<string, unknown>,
	rootTools: ReadonlyArray<{
		toolId: string;
		config?: Record<string, unknown> | null;
	}>,
): Set<string> | null {
	if (!toolName || toolName === "code" || toolName === "get_info") return null;
	if (toolName === "home__read_turn_context")
		return new Set(["home", "os", "work", "tedis"]);
	if (toolName === "home__read_work_boundary")
		return new Set(["home", "work", "projects", "tedis"]);
	const root = rootTools.find((tool) => tool.toolId === toolName);
	if (root) {
		const transport = root.config?.transport ?? "rpc";
		// An API call needs no catalog; other transports may read loaded tools.
		if (transport === "rpc") return new Set();
		if (transport !== "catalog") return null;
		if (root.config?.endpoint === "catalog/search")
			return typeof args.namespace === "string" && args.namespace
				? new Set([args.namespace])
				: null;
		const callable = typeof args.callable === "string" ? args.callable : "";
		const dot = callable.indexOf(".");
		return dot > 0 ? new Set([callable.slice(0, dot)]) : null;
	}
	// Aggregated tools keep the raw entry prefix (`acme-catalog__search`),
	// while namespace matching compares the sanitized Code Mode namespace.
	const separator = toolName.indexOf("__");
	return separator > 0
		? new Set([toolName.slice(0, separator).replace(/[^a-zA-Z0-9_]/g, "_")])
		: new Set();
}

export function filterAggregateAppsForCodeNamespaces(
	entries: AggregateAppEntry[],
	namespaces: Set<string> | null,
	namespaceOverrides?: Record<string, string>,
): AggregateAppEntry[] {
	if (!namespaces) return entries;
	if (namespaces.size === 0) return [];
	const matchedNamespaces = new Set<string>();
	const filtered = entries.filter((entry) => {
		const candidates = aggregateAppNamespaceCandidates(
			entry,
			namespaceOverrides,
		);
		let matched = false;
		for (const candidate of candidates) {
			if (namespaces.has(candidate)) {
				matchedNamespaces.add(candidate);
				matched = true;
			}
		}
		if (entry.organizationMount) {
			for (const ns of namespaces) {
				if (isOrganizationMountNamespace(entry.prefix ?? entry.slug, ns)) {
					matchedNamespaces.add(ns);
					matched = true;
				}
			}
		}
		if (matched) return true;
		// The platform-operator admin app (slug "tedix") stores tools whose Code
		// Mode namespaces are derived from endpoint path prefixes (e.g.
		// "tedis/list" → namespace "tedis", "workflows/listRuns" → "workflows").
		// These do not match the entry slug "tedix", so the standard candidate
		// check above misses them. When a directly-called namespace matches any
		// platform-operator Code Mode namespace, include the "tedix" entry so
		// those tools are hydrated on demand — same lazy, bounded behavior as
		// aggregate app hydration.
		if (candidates.has(PLATFORM_OPERATOR_ADMIN_APP_SLUG)) {
			const platformMatches = [...namespaces].filter((ns) =>
				PLATFORM_OPERATOR_CODE_MODE_NAMESPACES.has(ns),
			);
			for (const ns of platformMatches) matchedNamespaces.add(ns);
			return platformMatches.length > 0;
		}
		return false;
	});
	// Fail-open for unmatched namespaces: PLATFORM_OPERATOR_CODE_MODE_NAMESPACES
	// only covers the statically-defined tool endpoints, but the admin app also
	// serves a long tail of D1-synced namespaces (skills, memory, rationale,
	// kernel, submissions, …) that discovery can see. A snippet calling
	// `skills.list_skills_by_org(...)` directly (no `discover.` reference) used
	// would filter the admin entry out, so the namespace was never mounted and
	// the sandbox threw a misleading "skills is not defined". When any
	// requested namespace matched nothing, include the
	// platform-operator admin entry so its D1 tail is hydrated. Local variables
	// in the snippet can land here too (`results.map(...)`) — that only costs
	// one extra entry hydration, never correctness.
	const hasUnmatched = [...namespaces].some((ns) => !matchedNamespaces.has(ns));
	if (hasUnmatched) {
		const adminEntry = entries.find((entry) =>
			aggregateAppNamespaceCandidates(entry, namespaceOverrides).has(
				PLATFORM_OPERATOR_ADMIN_APP_SLUG,
			),
		);
		if (adminEntry && !filtered.includes(adminEntry)) {
			filtered.push(adminEntry);
		}
	}
	return filtered;
}

/**
 * Mounts for a program that names Tedix's own tools without an organization
 * (`work.list_work_items`). On Connect those names run in the default
 * organization only (`platformCallableOwners`), so the other mounts cannot
 * serve them; loading all ten organizations took 1-5 s of CPU per call and
 * held up other calls on the isolate (26 Dec 2026). A mount whose name appears
 * anywhere in the program is kept. Returns null when a name is neither, or is
 * the staff namespace, which only the platform operator's mount serves.
 */
export function selectDefaultOrganizationMounts(
	mounts: AggregateAppEntry[],
	program: { code: string; references: ReadonlySet<string> } | null,
	defaultOrganizationId: string | undefined,
): AggregateAppEntry[] | null {
	if (!program || !defaultOrganizationId) return null;
	const names = [...program.references];
	const isMount = (name: string) =>
		mounts.some((mount) =>
			isOrganizationMountNamespace(mount.prefix ?? mount.slug, name),
		);
	const isPlatform = (name: string) =>
		name === PLATFORM_OPERATOR_ADMIN_APP_SLUG ||
		(name !== PLATFORM_ADMIN_NAMESPACE &&
			PLATFORM_OPERATOR_CODE_MODE_NAMESPACES.has(name));
	if (
		!names.some(isPlatform) ||
		!names.every((name) => isPlatform(name) || isMount(name)) ||
		!mounts.some((mount) => mount.organizationId === defaultOrganizationId)
	)
		return null;
	return mounts.filter(
		(mount) =>
			mount.organizationId === defaultOrganizationId ||
			names.some((name) =>
				isOrganizationMountNamespace(mount.prefix ?? mount.slug, name),
			) ||
			program.code.includes(
				(mount.prefix ?? mount.slug).replace(/[^a-zA-Z0-9_]/g, "_"),
			),
	);
}

/** A bounded Connect request still reads shards, only for the named mounts. */
export function selectDiscoveryMounts(
	mounts: AggregateAppEntry[],
	namespaces: Set<string> | null,
): AggregateAppEntry[] {
	if (!namespaces?.size) return mounts;
	const selected = new Set<AggregateAppEntry>();
	for (const namespace of namespaces) {
		const matches = mounts.filter((mount) =>
			isOrganizationMountNamespace(mount.prefix ?? mount.slug, namespace),
		);
		// An unresolved name may need a built-in or runtime-selected binding.
		if (!matches.length) return mounts;
		for (const mount of matches) selected.add(mount);
	}
	return mounts.filter((mount) => selected.has(mount));
}

export function filterAggregateTedisForCodeNamespaces(
	entries: AggregateTediEntry[] | undefined,
	namespaces: Set<string> | null,
): AggregateTediEntry[] | undefined {
	if (!entries || !namespaces) return entries;
	if (namespaces.size === 0) return [];
	// flow.* resolves its owner from mounted workflow capabilities. Hydrate the
	// small configured workforce so tenant gateways without a `cto` namespace can
	// select their sole operator; ambiguous gateways require an explicit tediSlug.
	if (namespaces.has("flow")) return entries;
	return entries.filter((entry) =>
		namespaces.has(aggregateTediNamespace(entry)),
	);
}
