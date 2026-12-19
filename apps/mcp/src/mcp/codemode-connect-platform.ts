import { isRecord } from "@tedix/api-contract/utils/is-record";
import { PLATFORM_ADMIN_NAMESPACE } from "@tedix/api-contract/utils/platform-namespaces";
import { resolveMcpToolNamespace } from "@tedix/mcp-shared/auth/tool-namespaces";
import { resolveConnectOrganization } from "../connect-organization";
import { organizationAppNamespace } from "./aggregate-namespaces";
import { projectedToolIdentity } from "./codemode-catalog-entries";
import { PLATFORM_OPERATOR_ADMIN_APP_SLUG } from "./platform-operator-aggregation";
import type { ServerContext } from "./server-context";

export const CONNECT_PLATFORM_NAMESPACE = "tedix";

export function connectPlatformMounts(
	server: Pick<ServerContext, "callerIdentity" | "appSlug" | "appMetadata">,
) {
	const selected = server.callerIdentity?.verifiedMultiOrgOrganizations;
	if (
		server.appSlug !== "connect" ||
		server.appMetadata?.mcpConfig?.multiOrgConsent !== true ||
		server.callerIdentity?.authType !== "oauth" ||
		!selected?.length
	)
		return undefined;
	const namespace = (gatewaySlug: string) =>
		organizationAppNamespace(gatewaySlug, { slug: CONNECT_PLATFORM_NAMESPACE });
	const defaultOrganization = selected.find(
		(org) =>
			org.organizationId ===
			server.callerIdentity?.connectDefaultOrganization?.organizationId,
	);
	return {
		byNamespace: new Map(
			selected.map((org) => [namespace(org.gatewaySlug), org.organizationId]),
		),
		resolve(target: unknown) {
			if (target === undefined && defaultOrganization) {
				return {
					namespace: namespace(defaultOrganization.gatewaySlug),
					organization: defaultOrganization.organizationId,
				};
			}
			if (typeof target !== "string" || !target.trim()) {
				throw new Error("Pass a selected organization slug, ID or tenant ID.");
			}
			const org = resolveConnectOrganization(
				{ organizations: selected },
				target,
			);
			return {
				namespace: namespace(org.gatewaySlug),
				organization: org.organizationId,
			};
		},
	};
}

/**
 * Platform tools answer to the same callables and arguments on Connect and on
 * an organization gateway: `tedix.<tool>` and its endpoint namespace, such as
 * `billing.<tool>`. Platform-audience tools have no alias: they are
 * `platform.<tool>` everywhere. On Connect both run in the execution's organization (the
 * code tool's `organization` option, else the default selection). Returns
 * each alias callable with the projected owner key it runs; a mounted
 * callable is never shadowed.
 */
export function platformCallableOwners(
	server: ServerContext,
	namespaceOverrides: Record<string, string> | undefined,
	collisionKeys: ReadonlySet<string>,
): Map<string, string> {
	const owners = new Map<string, string>();
	const mounts = connectPlatformMounts(server);
	let mountNamespace: string | undefined;
	if (mounts) {
		try {
			mountNamespace = mounts.resolve(undefined).namespace;
		} catch {
			return owners;
		}
	}
	const mounted = new Set<string>();
	const aliases: Array<[string, string]> = [];
	for (const [toolId, tool] of server.loadedTools) {
		const identity = projectedToolIdentity(toolId, tool, namespaceOverrides);
		if (collisionKeys.has(identity.ownerKey)) continue;
		mounted.add(identity.ownerKey);
		const config = isRecord(tool.config) ? tool.config : {};
		const platformTool = mountNamespace
			? identity.namespace === mountNamespace
			: config._sourceAppSlug === PLATFORM_OPERATOR_ADMIN_APP_SLUG &&
				config._aggregateNamespace === undefined &&
				config._multiOrgOrganizationId === undefined;
		// Staff tools answer only to `platform.<tool>`.
		if (!platformTool || identity.namespace === PLATFORM_ADMIN_NAMESPACE)
			continue;
		aliases.push([
			`${CONNECT_PLATFORM_NAMESPACE}.${identity.safeName}`,
			identity.ownerKey,
		]);
		if (mountNamespace) {
			const { _aggregateNamespace: _mount, ...own } = config;
			const endpointNamespace = resolveMcpToolNamespace({
				toolId,
				config: own,
			});
			aliases.push([
				`${endpointNamespace}.${identity.safeName}`,
				identity.ownerKey,
			]);
		}
	}
	for (const [callable, ownerKey] of aliases) {
		if (!mounted.has(callable) && !owners.has(callable))
			owners.set(callable, ownerKey);
	}
	return owners;
}
