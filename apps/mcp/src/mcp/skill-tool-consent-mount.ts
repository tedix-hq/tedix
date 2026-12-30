import { isExternalSkillWrite } from "@tedix/api-contract/utils/skill-tool-policy";
import { sanitizeToolName } from "@cloudflare/codemode";
import { SkillToolConsentMountSchema } from "@tedix/api-contract/schemas/mcp-governance";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import type { AppTool } from "./server-context";
import { thirdPartyTransport } from "./approval-policy";
import {
	tenantPolicyCrossMountDigest,
	tenantPolicyDescriptorDigest,
} from "./tenant-policy-digest";
import { resolvePolicyMountPath } from "./tenant-policy-mount-resolution";

/** Bind consent to the reviewed operation, source row and effective configuration. */
export async function skillToolConsentMount(
	tool: AppTool,
	rootAppId: string,
	sourceAppId: string,
	sourceToolId: string,
) {
	const config = tool.config;
	const auth = isRecord(config?.auth) ? config.auth : null;
	const instance =
		auth?.connectionInstanceId ?? config?._aggregateConnectionInstanceId;
	if (
		!tool.id ||
		tool.enabled === false ||
		(isExternalSkillWrite(tool)
			? typeof config?.baseUrl !== "string" ||
				!config.baseUrl.startsWith("https://") ||
				!config.endpoint ||
				config._sourceEmbeddedHostDelegation ||
				auth?.credentialPreference ||
				config.bodyEncoding !== undefined
			: tool.annotations?.destructiveHint !== true ||
				tool.annotations.readOnlyHint === true ||
				thirdPartyTransport(tool) !== "mcp" ||
				config?.mcpToolName !== sourceToolId) ||
		auth?.type !== "connection" ||
		(auth.credentialScope ?? auth.scope ?? "tenant") !== "tenant" ||
		auth.clientCredentials ||
		!auth.connectionId
	)
		return null;

	const result = SkillToolConsentMountSchema.safeParse({
		sourceAppId,
		sourceToolId,
		providerId: auth.connectionId,
		connectionInstanceId: instance,
		requestedScopes: auth.scopes ?? [],
		mountDigest: await tenantPolicyDescriptorDigest({
			rootAppId,
			sourceAppId,
			sourceToolId,
			toolRowId: tool.id,
			toolDigest: await tenantPolicyCrossMountDigest(tool),
		}),
	});
	return result.success ? result.data : null;
}

export async function resolveSkillToolConsentMount(input: {
	env: CloudflareEnv;
	organizationId: string;
	rootAppId: string;
	mountedToolId: string;
	sourceToolId: string;
}) {
	const mount = await resolvePolicyMountPath(input);
	if (
		!mount ||
		!["app-tool", "foreign-source"].includes(mount.sourceKind) ||
		(isExternalSkillWrite(mount.tool)
			? mount.tool.toolId.split("__").at(-1) !== input.sourceToolId
			: mount.tool.config?.mcpToolName !== input.sourceToolId) ||
		(mount.sourceKind === "app-tool" &&
			mount.sourceToolId !== input.sourceToolId)
	)
		return null;
	// Foreign base apps enter this path only through the gateway's normal
	// organization-owned aggregate resolution and source sharing checks.
	return skillToolConsentMount(
		mount.tool,
		input.rootAppId,
		mount.sourceAppId,
		input.sourceToolId,
	);
}

export async function handleSkillToolConsentMount(
	request: Request,
	env: CloudflareEnv,
) {
	if (!isServiceBinding(request.headers))
		return Response.json(
			{ error: "Service binding required" },
			{ status: 403 },
		);

	const input: unknown = await request.json().catch(() => null);
	if (
		!isRecord(input) ||
		typeof input.organizationId !== "string" ||
		typeof input.rootAppId !== "string" ||
		typeof input.appSlug !== "string" ||
		typeof input.toolId !== "string"
	)
		return Response.json({ error: "Invalid consent target" }, { status: 400 });

	try {
		const { organizationId, rootAppId, appSlug, toolId } = input;
		const candidates =
			typeof input.mountedToolId === "string"
				? [input.mountedToolId]
				: [toolId, `${sanitizeToolName(appSlug)}__${toolId}`];
		for (const mountedToolId of new Set(candidates)) {
			const mount = await resolveSkillToolConsentMount({
				env,
				organizationId,
				rootAppId,
				mountedToolId,
				sourceToolId: toolId,
			});
			if (mount) return Response.json(mount);
		}
		return Response.json(
			{ error: "Consent target cannot be verified" },
			{ status: 404 },
		);
	} catch {
		return Response.json(
			{ error: "Consent target verification unavailable" },
			{ status: 503 },
		);
	}
}
