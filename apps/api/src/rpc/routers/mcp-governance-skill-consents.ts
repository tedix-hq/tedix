import { SkillToolConsentMountSchema } from "@tedix/api-contract/schemas/mcp-governance";
import {
	readPinnedCapabilityManifest,
	type CapabilityManifest,
} from "@tedix/api-contract/utils/skill-manifest";
import { getAppBySlugForOrg } from "@tedix/db/queries/apps";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import { resolveSkillMcpNamespaceSlugs } from "@tedix/db/queries/cognitive/skill-mcp-runtime-bindings";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import {
	insertSkillToolConsent,
	listSkillToolConsents as listConsents,
	readLatestSkillToolConsent,
	revokeSkillToolConsent as revokeConsent,
} from "@tedix/db/queries/skill-tool-consents";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { isActiveOwnerOrAdmin } from "../org-membership";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { resolveCredentialChain } from "./connections/policy-resolution";
import { resolveSkillWorkflowInput } from "./cognitive-skill-runs/run-input";
import {
	assertGatewayOrganization,
	authOs,
	hasVerifiedUserScope,
	serviceOs,
} from "./mcp-governance-context";

const activeStates = new Set(["active", "proven", "crystallized"]);

async function consentReviewer(context: BaseContext) {
	const organizationId = requireOrgId(context);
	const userId = context.userId;
	if (
		context.authType !== "user" ||
		!userId ||
		context.user?.sub !== userId ||
		context.externalAgentPrincipalId ||
		context.ownerHostSessionId ||
		context.tediId ||
		!(await isActiveOwnerOrAdmin(context, organizationId, userId))
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only an active organization owner or admin can manage skill tool consent",
		);
	return { organizationId, userId };
}

async function canBindDeclaredTool(
	context: BaseContext,
	organizationId: string,
	input: {
		skillId: string;
		namespace: string;
		method: string;
		appSlug: string;
	},
	manifest: CapabilityManifest | null,
) {
	if (
		manifest?.expectedAnnotations.destructive !== true ||
		manifest.expectedAnnotations.readOnly === true ||
		!manifest.mcp[input.namespace]?.includes(input.method) ||
		!Object.hasOwn(manifest.mcp, input.namespace)
	)
		return false;
	const { namespaceToSlug } = await resolveSkillMcpNamespaceSlugs(context.db, {
		organizationId,
		skillId: input.skillId,
		namespaces: [input.namespace],
	});
	return (
		Object.hasOwn(namespaceToSlug, input.namespace) &&
		namespaceToSlug[input.namespace] === input.appSlug
	);
}

export const issueSkillToolConsent = authOs.issueSkillToolConsent
	.use(AUTHZ.settingsWrite)
	.handler(async ({ context, input }) => {
		const { organizationId, userId } = await consentReviewer(context);
		if (!hasVerifiedUserScope(context, "connections.execute"))
			throw createError(
				ErrorCodes.FORBIDDEN,
				"A connection execution grant is required to review the consent target",
			);
		const expiresAt = new Date(input.expiresAt).toISOString();
		if (Date.parse(expiresAt) <= Date.now())
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Consent expiry must be in the future",
			);
		const { skill, capabilityManifest, workflowSource } =
			await resolveSkillWorkflowInput(context, organizationId, {
				skillId: input.skillId,
				tediId: input.tediId,
				expectedSkillRevision: input.skillRevision,
			});
		if (
			!activeStates.has(skill.lifecycleState ?? "") ||
			!(await canBindDeclaredTool(
				context,
				organizationId,
				input,
				capabilityManifest,
			))
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"An active skill revision must declare this exact destructive tool",
			);

		const [app, org] = await Promise.all([
			getAppBySlugForOrg(context.db, input.appSlug, organizationId),
			getOrganizationById(context.db, organizationId),
		]);
		if (!app || app.visibility === "disabled" || !org?.descopeTenantId)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"The skill's organization gateway app is unavailable",
			);
		const response = await context.env.MCP_SERVICE.fetch(
			"https://mcp.internal/_internal/skill-tool-consent/mount",
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Service-Binding": "true",
				},
				body: JSON.stringify({
					organizationId,
					rootAppId: app.id,
					appSlug: input.appSlug,
					toolId: input.toolId,
				}),
			},
		);
		const mount = SkillToolConsentMountSchema.safeParse(
			response.ok ? await response.json() : null,
		);
		if (
			!mount.success ||
			mount.data.sourceToolId !== input.toolId ||
			input.method !== input.toolId.replaceAll("-", "_")
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"The destructive tool or its exact connection could not be verified",
			);
		const headers = new Headers(context.headers);
		headers.set("X-Tedix-Mcp-Tool-Id", mount.data.sourceToolId);
		const connection = await resolveCredentialChain(
			{ ...context, headers },
			{
				organizationId,
				descopeTenantId: org.descopeTenantId,
				providerId: mount.data.providerId,
				scopes: mount.data.requestedScopes,
				connectionInstanceId: mount.data.connectionInstanceId,
				callerUserId: userId,
				scope: "tenant",
				includeAccountRevision: true,
				delegatedToolUse: { appId: mount.data.sourceAppId, arguments: {} },
			},
		);
		const selected = connection.selectedCredential;
		if (
			selected.scope !== "tenant" ||
			selected.organizationId !== organizationId ||
			selected.providerId !== mount.data.providerId ||
			selected.connectionInstanceId !== mount.data.connectionInstanceId ||
			!selected.accountRevisionDigest
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"The tenant connection does not have a verifiable account revision",
			);

		return insertSkillToolConsent(context.db, {
			...input,
			expiresAt,
			id: crypto.randomUUID(),
			organizationId,
			workflowSha256: await sha256Hex(workflowSource),
			mountDigest: mount.data.mountDigest,
			accountRevisionDigest: selected.accountRevisionDigest,
			consentedBy: userId,
			consentedAt: new Date().toISOString(),
		});
	});

export const listSkillToolConsents = authOs.listSkillToolConsents
	.use(AUTHZ.settingsRead)
	.handler(async ({ context, input }) => {
		const { organizationId } = await consentReviewer(context);
		return {
			data: await listConsents(context.db, organizationId, input.skillId),
		};
	});

export const revokeSkillToolConsent = authOs.revokeSkillToolConsent
	.use(AUTHZ.settingsWrite)
	.handler(async ({ context, input }) => {
		const { organizationId, userId } = await consentReviewer(context);
		const consent = await revokeConsent(
			context.db,
			organizationId,
			input.id,
			userId,
		);
		if (!consent)
			throw createError(ErrorCodes.NOT_FOUND, "Skill tool consent not found");
		return consent;
	});

export const resolveSkillToolConsent =
	serviceOs.resolveSkillToolConsent.handler(async ({ context, input }) => {
		await assertGatewayOrganization(context, input.organizationId);
		const consent = await readLatestSkillToolConsent(context.db, input);
		if (!consent) return { consent: null };
		const refused = { consent };
		if (
			consent.revokedAt ||
			!(Date.parse(consent.expiresAt) > Date.now()) ||
			consent.mountDigest !== input.mountDigest ||
			consent.namespace !== input.namespace ||
			consent.method !== input.method
		)
			return refused;
		const [run, skill, activeReviewer] = await Promise.all([
			getSkillRun(
				context.db,
				input.runId,
				input.organizationId,
				context.env.ENVIRONMENT,
			),
			getSkillEntry(context.db, input.skillId, input.organizationId),
			isActiveOwnerOrAdmin(context, input.organizationId, consent.consentedBy),
		]);
		const workflow = (skill?.files as Record<string, string> | null)?.[
			"scripts/workflow.ts"
		];
		if (
			!activeReviewer ||
			!run ||
			run.skillId !== input.skillId ||
			run.tediId !== input.tediId ||
			run.skillRevision !== consent.skillRevision ||
			run.workflowSourceHash !== consent.workflowSha256 ||
			run.executionEpoch !== input.executionEpoch ||
			run.workflowRetiredAt ||
			run.restartRequestedAt ||
			run.certification ||
			run.status !== "running" ||
			!skill ||
			!activeStates.has(skill.lifecycleState ?? "") ||
			skill.revision !== consent.skillRevision ||
			!workflow ||
			(await sha256Hex(workflow)) !== consent.workflowSha256 ||
			!(await canBindDeclaredTool(
				context,
				input.organizationId,
				input,
				readPinnedCapabilityManifest(run.capabilityManifest),
			))
		)
			return refused;
		return { consent, accountRevisionDigest: consent.accountRevisionDigest };
	});
