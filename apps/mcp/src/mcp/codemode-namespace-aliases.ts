import type { NamespaceGroup } from "@tedix/mcp-shared/compact-types";
import {
	mergedPlatformNamespace,
	platformRouterRoot,
} from "@tedix/api-contract/utils/platform-namespaces";
import { projectedToolIdentity } from "./codemode-catalog-entries";
import { lazyRecord } from "./codemode-execution";
import type { ServerContext } from "./server-context";

/**
 * Add the platform alias namespaces from `platformCallableOwners` to `groups`.
 * An alias forwards its arguments unchanged to the owner's binding; a mounted
 * tool of the same name wins. Returns the namespaces that exist only as
 * aliases.
 */
export function addPlatformAliasGroups(
	groups: Map<string, NamespaceGroup>,
	owners: ReadonlyMap<string, string>,
): Set<string> {
	const byNamespace = new Map<string, Map<string, string>>();
	for (const [callable, ownerKey] of owners) {
		const dot = callable.indexOf(".");
		const namespace = callable.slice(0, dot);
		if (!byNamespace.has(namespace)) byNamespace.set(namespace, new Map());
		byNamespace.get(namespace)!.set(callable.slice(dot + 1), ownerKey);
	}
	const aliasOnly = new Set<string>();
	for (const [namespace, aliases] of byNamespace) {
		const mounted = groups.get(namespace);
		if (!mounted) aliasOnly.add(namespace);
		const names = new Set([
			...Object.keys(mounted?.fns ?? {}),
			...aliases.keys(),
		]);
		groups.set(namespace, {
			get schemas() {
				return mounted?.schemas ?? {};
			},
			fns: lazyRecord([...names], (name) => {
				if (mounted && Object.hasOwn(mounted.fns, name))
					return mounted.fns[name]!;
				const ownerKey = aliases.get(name)!;
				const dot = ownerKey.indexOf(".");
				return groups.get(ownerKey.slice(0, dot))!.fns[
					ownerKey.slice(dot + 1)
				]!;
			}),
		});
	}
	return aliasOnly;
}

/**
 * Retired platform namespaces (`tedi`, `agent`, `org`, …) stay callable for
 * installed CLIs and stored skills. Each alias exposes only the tools that
 * namespace owned before it merged into a product noun, and routes to the same
 * function, so authorization, approvals and receipts use the current name.
 * Aliases never reach discovery, type text or namespace counts.
 */
export function withLegacyNamespaceAliases(
	serverCtx: ServerContext,
	namespaceOverrides: Record<string, string> | undefined,
	collisionKeys: ReadonlySet<string>,
	groups: Map<string, NamespaceGroup>,
): Map<string, NamespaceGroup> {
	const aliased = new Map<string, Map<string, [string, string]>>();
	for (const [toolId, tool] of serverCtx.loadedTools) {
		const root = platformRouterRoot(tool);
		if (root === undefined || groups.has(root)) continue;
		const { namespace, safeName, ownerKey } = projectedToolIdentity(
			toolId,
			tool,
			namespaceOverrides,
		);
		if (root === namespace || collisionKeys.has(ownerKey)) continue;
		if (mergedPlatformNamespace(root) !== namespace) continue;
		let names = aliased.get(root);
		if (!names) aliased.set(root, (names = new Map()));
		names.set(safeName, [namespace, safeName]);
	}
	if (aliased.size === 0) return groups;
	const withAliases = new Map(groups);
	for (const [root, names] of aliased)
		withAliases.set(root, {
			schemas: {},
			fns: lazyRecord(
				[...names.keys()],
				(name) => groups.get(names.get(name)![0])!.fns[names.get(name)![1]]!,
			),
		});
	return withAliases;
}
