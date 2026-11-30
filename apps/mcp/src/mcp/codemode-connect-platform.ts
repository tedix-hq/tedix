import { isRecord } from "@tedix/api-contract/utils/is-record";
import { resolveConnectOrganization } from "../connect-organization";
import { organizationAppNamespace } from "./aggregate-namespaces";
import type { ServerContext } from "./server-context";

export const CONNECT_PLATFORM_NAMESPACE = "tedix";

export function connectPlatformMounts(server: ServerContext) {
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

export function connectPlatformInputSchema(
	input: unknown,
	organizationRequired: boolean,
) {
	const schema = isRecord(input) ? input : { type: "object" };
	const required = [
		...(organizationRequired ? ["organization"] : []),
		...(Array.isArray(schema.required) && schema.required.length
			? ["args"]
			: []),
	];
	return {
		type: "object",
		properties: {
			organization: {
				type: "string",
				description: "Selected organization slug, ID or Descope tenant ID.",
			},
			args: schema,
		},
		...(required.length ? { required } : {}),
		additionalProperties: false,
		...(schema.$defs ? { $defs: schema.$defs } : {}),
		...(schema.definitions ? { definitions: schema.definitions } : {}),
	};
}
