import { SkillToolConsentMountSchema } from "@tedix/api-contract/schemas/mcp-governance";
import { parseCapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";
import { getAppBySlugForOrg } from "@tedix/db/queries/apps";
import { resolveSkillMcpNamespaceSlugs } from "@tedix/db/queries/cognitive/skill-mcp-runtime-bindings";
import { getConnectionInstance } from "@tedix/db/queries/connection-instances";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { resolveCredentialChain } from "./connections/policy-resolution";
import { hasVerifiedUserScope } from "./mcp-governance-context";
import { readLatestSkillToolConsent } from "@tedix/db/queries/skill-tool-consents";
import type { SkillEntry } from "@tedix/db/schema/cognitive";
import { createError, ErrorCodes, type BaseContext } from "../orpc";
import {
	collectPreviewToolsForApp,
	loadPreviewGraph,
} from "./mcp-server-preview";
import { ACTIVE_SKILL_STATES } from "./skill-tool-run";

export async function readConsentMount(
	context: BaseContext,
	target: {
		organizationId: string;
		rootAppId: string;
		appSlug: string;
		toolId: string;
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
	return mount.sourceToolId === target.toolId ? mount : null;
}

export async function skillConsentRows(
	context: BaseContext,
	organizationId: string,
	skill: SkillEntry,
	tediId: string,
) {
	const manifest = parseCapabilityManifest(
		skill.files?.["SKILL.md"] ?? skill.content ?? "",
	);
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
		const declared = new Map<string, string | null>();
		for (const tool of catalog.tools) {
			if (
				tool.annotations?.destructiveHint !== true ||
				tool.annotations.readOnlyHint === true
			)
				continue;
			const id = tool.prefix
				? tool.toolId.slice(tool.prefix.length + 2)
				: tool.toolId;
			declared.set(id, tool.title ?? null);
		}
		for (const [toolId, title] of declared) {
			const method = toolId.replaceAll("-", "_");
			if (!manifest.mcp[namespace]?.includes(method)) continue;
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
				title,
				rootAppId: app.id,
				eligible,
				consentId: current ? latest.id : null,
				recordedAccount: current ? latest.accountRevisionDigest : null,
				recordedMount: current ? latest.mountDigest : null,
			});
		}
	}
	return rows;
}

/** Both preview and issue must resolve exactly the account the gateway would use. */
export async function consentAccountRevision(
	context: BaseContext,
	organizationId: string,
	descopeTenantId: string,
	userId: string,
	mount: NonNullable<Awaited<ReturnType<typeof readConsentMount>>>,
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
		const { rootAppId, eligible, recordedAccount, recordedMount, ...tool } =
			row;
		const mount = eligible
			? await readConsentMount(context, {
					organizationId,
					rootAppId,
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
		const accountRevision =
			account &&
			mount &&
			org?.descopeTenantId &&
			hasVerifiedUserScope(context, "connections.execute")
				? await consentAccountRevision(
						context,
						organizationId,
						org.descopeTenantId,
						userId,
						mount,
					).catch(() => null)
				: null;
		tools.push({
			...tool,
			// Do not label an old permission with a different account's name.
			account:
				tool.consentId &&
				(recordedMount !== mount?.mountDigest ||
					recordedAccount !== accountRevision)
					? null
					: account,
			mountDigest: mount?.mountDigest ?? null,
			accountRevision,
		});
	}
	return tools;
}
