import { isExternalSkillWrite } from "@tedix/api-contract/utils/skill-tool-policy";
import { ORPCError } from "@orpc/server";
import { SkillToolConsentMountSchema } from "@tedix/api-contract/schemas/mcp-governance";
import { parseCapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";
import { getAppBySlugForOrg } from "@tedix/db/queries/apps";
import { resolveSkillMcpNamespaceSlugs } from "@tedix/db/queries/cognitive/skill-mcp-runtime-bindings";
import { getConnectionInstance } from "@tedix/db/queries/connection-instances";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import {
	CONNECTION_CONSUMER_NOT_GRANTED,
	type ConsentReviewConsumer,
} from "./connections/consumer-grant-resolution";
import { resolveCredentialChain } from "./connections/policy-resolution";
import { hasVerifiedUserScope } from "./mcp-governance-context";
import { readLatestSkillToolConsent } from "@tedix/db/queries/skill-tool-consents";
import { getToolByAppAndToolId } from "@tedix/db/queries/tools/app-tools";
import type { SkillEntry } from "@tedix/db/schema/cognitive";
import { createError, ErrorCodes, type BaseContext } from "../orpc";
import { isProductSessionWithConnectionAccess } from "../orpc-authorization";
import {
	collectPreviewToolsForApp,
	loadPreviewGraph,
	type PreviewTool,
} from "./mcp-server-preview";
import { ACTIVE_SKILL_STATES } from "./skill-tool-run";

/**
 * An OAuth or external-login session needs connections.execute. A Tedix session
 * carries no scopes, so the person's own right to manage connections decides.
 */
export function canReviewConsentAccount(
	context: BaseContext,
	organizationId: string,
): boolean {
	return (
		hasVerifiedUserScope(context, "connections.execute") ||
		(context.oidcScopes === undefined &&
			isProductSessionWithConnectionAccess(context, organizationId))
	);
}

/** The skill runtime calls the bare name first, then a unique prefixed name. */
export function consentCatalogTarget(tools: PreviewTool[], toolId: string) {
	const direct = tools.find((tool) => tool.toolId === toolId);
	if (direct) return direct;
	const matches = tools.filter((tool) => tool.toolId.endsWith(`__${toolId}`));
	return matches.length === 1 ? matches[0] : undefined;
}

export async function readConsentMount(
	context: BaseContext,
	target: {
		organizationId: string;
		rootAppId: string;
		appSlug: string;
		toolId: string;
		mountedToolId: string;
		sourceAppId: string;
	},
) {
	const response = await context.env.MCP_SERVICE.fetch(
		"https://mcp.internal/_internal/skill-tool-consent/mount",
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Service-Binding": "true",
			},
			body: JSON.stringify(target),
		},
	);
	if (response.status === 404) return null;
	if (!response.ok)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Could not check the tool's connected account",
		);
	const mount = SkillToolConsentMountSchema.parse(await response.json());
	return mount.sourceToolId === target.toolId &&
		mount.sourceAppId === target.sourceAppId
		? mount
		: null;
}

export async function skillConsentRows(
	context: BaseContext,
	organizationId: string,
	skill: SkillEntry,
	tediId: string,
) {
	const manifest = parseCapabilityManifest(skill.content ?? "");
	const namespaces = Object.keys(manifest.mcp);
	const { namespaceToSlug } = await resolveSkillMcpNamespaceSlugs(context.db, {
		organizationId,
		skillId: skill.id,
		namespaces,
	});
	const rows = [];
	for (const namespace of namespaces) {
		const appSlug = namespaceToSlug[namespace];
		if (!appSlug || !Object.hasOwn(namespaceToSlug, namespace)) continue;
		const app = await getAppBySlugForOrg(context.db, appSlug, organizationId);
		if (!app || app.organizationId !== organizationId) continue;
		const catalog = collectPreviewToolsForApp(
			app,
			await loadPreviewGraph(context.db, app),
		);
		const declared = new Map<string, PreviewTool>();
		for (const tool of catalog.tools) {
			if (
				(!isExternalSkillWrite(tool) &&
					tool.annotations?.destructiveHint !== true) ||
				tool.annotations?.readOnlyHint === true
			)
				continue;
			const id = tool.prefix
				? tool.toolId.slice(tool.prefix.length + 2)
				: tool.toolId;
			declared.set(id, tool);
		}
		for (const [toolId, declaredTool] of declared) {
			const method = toolId.replaceAll("-", "_");
			if (!manifest.mcp[namespace]?.includes(method)) continue;
			const target = consentCatalogTarget(catalog.tools, toolId);
			if (
				target &&
				((!isExternalSkillWrite(target) &&
					target.annotations?.destructiveHint !== true) ||
					target.annotations?.readOnlyHint === true)
			)
				continue;
			const { title, sourceAppId } = target ?? declaredTool;
			const latest = await readLatestSkillToolConsent(context.db, {
				organizationId,
				skillId: skill.id,
				tediId,
				appSlug,
				toolId,
			});
			const eligible =
				ACTIVE_SKILL_STATES.has(skill.lifecycleState ?? "") &&
				app.visibility !== "disabled" &&
				manifest.expectedAnnotations.destructive === true &&
				manifest.expectedAnnotations.readOnly !== true &&
				Boolean(skill.files?.["scripts/workflow.ts"]);
			const current =
				latest &&
				latest.skillRevision === skill.revision &&
				latest.namespace === namespace &&
				latest.method === method &&
				!latest.revokedAt &&
				Date.parse(latest.expiresAt) > Date.now() &&
				eligible;
			const status = current
				? ("allowed" as const)
				: latest
					? ("ended" as const)
					: ("not_allowed" as const);
			rows.push({
				namespace,
				method,
				status,
				appSlug,
				toolId,
				title: title ?? null,
				rootAppId: app.id,
				mountedToolId: target?.toolId ?? null,
				sourceAppId,
				eligible,
				consentId: current ? latest.id : null,
				recordedAccount: current ? latest.accountRevisionDigest : null,
				recordedMount: current ? latest.mountDigest : null,
			});
		}
	}
	return rows;
}

/**
 * Both preview and issue must resolve exactly the account the gateway would use.
 * The connection's own limits are checked for the reviewed tedi and skill
 * revision; only the account's digest leaves this function, never a credential.
 */
export async function consentAccountRevision(
	context: BaseContext,
	organizationId: string,
	descopeTenantId: string,
	userId: string,
	mount: NonNullable<Awaited<ReturnType<typeof readConsentMount>>>,
	consentReview: ConsentReviewConsumer,
) {
	const headers = new Headers(context.headers);
	headers.set("X-Tedix-Mcp-Tool-Id", mount.sourceToolId);
	const { selectedCredential: selected } = await resolveCredentialChain(
		{ ...context, headers },
		{
			organizationId,
			descopeTenantId,
			providerId: mount.providerId,
			scopes: mount.requestedScopes,
			connectionInstanceId: mount.connectionInstanceId,
			callerUserId: userId,
			scope: "tenant",
			includeAccountRevision: true,
			delegatedToolUse: { appId: mount.sourceAppId, arguments: {} },
			consentReview,
		},
	);
	if (
		selected.scope !== "tenant" ||
		selected.organizationId !== organizationId ||
		selected.providerId !== mount.providerId ||
		selected.connectionInstanceId !== mount.connectionInstanceId ||
		!selected.accountRevisionDigest
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"The tenant connection does not have a verifiable account revision",
		);
	return selected.accountRevisionDigest;
}

export async function reviewSkillConsentRows(
	context: BaseContext,
	organizationId: string,
	userId: string,
	skill: SkillEntry,
	tediId: string,
) {
	const org = await getOrganizationById(context.db, organizationId);
	const tools = [];
	for (const row of await skillConsentRows(
		context,
		organizationId,
		skill,
		tediId,
	)) {
		const {
			rootAppId,
			mountedToolId,
			sourceAppId,
			eligible,
			recordedAccount,
			recordedMount,
			...tool
		} = row;
		const source = await getToolByAppAndToolId(
			context.db,
			sourceAppId,
			tool.toolId,
		);
		const mount =
			eligible && mountedToolId
				? await readConsentMount(context, {
						organizationId,
						rootAppId,
						mountedToolId,
						sourceAppId,
						appSlug: tool.appSlug,
						toolId: tool.toolId,
					}).catch(() => null)
				: null;
		let account: string | null = null;
		if (mount?.connectionInstanceId) {
			const instance = await getConnectionInstance(
				context.db,
				{ organizationId },
				mount.connectionInstanceId,
				mount.providerId,
			);
			if (instance) account = `${mount.providerId} · ${instance.label}`;
		} else if (mount)
			account = `${mount.providerId} · Default organization account`;
		let accountRefusal: string | null = null;
		const accountRevision =
			account &&
			mount &&
			org?.descopeTenantId &&
			canReviewConsentAccount(context, organizationId)
				? await consentAccountRevision(
						context,
						organizationId,
						org.descopeTenantId,
						userId,
						mount,
						{ tediId, skill: { id: skill.id, revision: skill.revision } },
					).catch((error: unknown) => {
						if (
							error instanceof ORPCError &&
							error.data?.reason === CONNECTION_CONSUMER_NOT_GRANTED
						)
							accountRefusal = error.message;
						return null;
					})
				: null;
		tools.push({
			...tool,
			description: source?.description?.trim() || null,
			// Do not label an old permission with a different account's name.
			account:
				tool.consentId &&
				(recordedMount !== mount?.mountDigest ||
					recordedAccount !== accountRevision)
					? null
					: account,
			mountDigest: mount?.mountDigest ?? null,
			accountRevision,
			accountRefusal,
		});
	}
	return tools;
}
