import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import {
	canReviewConsentAccount,
	consentCatalogTarget,
	consentAccountRevision,
	readConsentMount,
	reviewSkillConsentRows,
} from "./skill-tool-consent-review";
import { assertExpectedSkillRevision } from "./cognitive-skill-runs/shared";
import {
	collectPreviewToolsForApp,
	loadPreviewGraph,
} from "./mcp-server-preview";
import { getAppBySlugForOrg } from "@tedix/db/queries/apps";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import {
	insertSkillToolConsent,
	listSkillToolConsents as listConsents,
	readLatestSkillToolConsent,
	revokeSkillToolConsent as revokeConsent,
} from "@tedix/db/queries/skill-tool-consents";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	getRequestOrganizationMembership,
	isActiveOwnerOrAdmin,
} from "../org-membership";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { resolveSkillWorkflowInput } from "./cognitive-skill-runs/run-input";
import {
	assertGatewayOrganization,
	authOs,
	serviceOs,
} from "./mcp-governance-context";
import {
	ACTIVE_SKILL_STATES,
	canBindDeclaredTool,
	readLiveSkillToolRun,
} from "./skill-tool-run";

/**
 * The signed-in person, named by sign-in subject: consent resolution and
 * account selection look people up by it. The subject can differ from the
 * Tedix user id, so the membership must belong to the resolved user.
 */
async function consentReviewer(context: BaseContext) {
	const organizationId = requireOrgId(context);
	const subject = context.user?.sub;
	const member =
		context.authType === "user" &&
		context.userId &&
		subject &&
		!context.externalAgentPrincipalId &&
		!context.ownerHostSessionId &&
		!context.tediId
			? await getRequestOrganizationMembership(context, organizationId, subject)
			: undefined;
	if (
		!subject ||
		!member ||
		member.userId !== context.userId ||
		member.status !== "active" ||
		!["owner", "admin"].includes(member.role)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only an active organization owner or admin can manage skill tool consent",
		);
	return { organizationId, userId: subject };
}

export const issueSkillToolConsent = authOs.issueSkillToolConsent
	.use(AUTHZ.settingsWrite)
	.handler(async ({ context, input }) => {
		const { organizationId, userId } = await consentReviewer(context);
		if (!canReviewConsentAccount(context, organizationId))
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
			!ACTIVE_SKILL_STATES.has(skill.lifecycleState ?? "") ||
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
		const { expectedMountDigest, expectedAccountRevision, ...scope } = input;
		const catalog = collectPreviewToolsForApp(
			app,
			await loadPreviewGraph(context.db, app),
		);
		const target = consentCatalogTarget(catalog.tools, input.toolId);
		const mount =
			target &&
			(await readConsentMount(context, {
				organizationId,
				rootAppId: app.id,
				appSlug: input.appSlug,
				toolId: input.toolId,
				mountedToolId: target.toolId,
				sourceAppId: target.sourceAppId,
			}));
		if (
			!mount ||
			(expectedMountDigest && mount.mountDigest !== expectedMountDigest) ||
			input.method !== input.toolId.replaceAll("-", "_")
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"The destructive tool or its exact connection could not be verified",
			);
		const accountRevisionDigest = await consentAccountRevision(
			context,
			organizationId,
			org.descopeTenantId,
			userId,
			mount,
			{
				tediId: input.tediId,
				skill: { id: skill.id, revision: skill.revision },
			},
		);
		if (
			expectedAccountRevision &&
			accountRevisionDigest !== expectedAccountRevision
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"The connected account changed. Review the account again.",
			);

		return insertSkillToolConsent(context.db, {
			...scope,
			expiresAt,
			id: crypto.randomUUID(),
			organizationId,
			workflowSha256: await sha256Hex(workflowSource),
			mountDigest: mount.mountDigest,
			accountRevisionDigest,
			consentedBy: userId,
			consentedAt: new Date().toISOString(),
		});
	});

export const listSkillToolConsents = authOs.listSkillToolConsents
	.use(AUTHZ.settingsRead)
	.handler(async ({ context, input }) => {
		const { organizationId, userId } = await consentReviewer(context);
		if (input.reviewForTedi) {
			const skill = await getSkillEntry(
				context.db,
				input.skillId,
				organizationId,
			);
			if (!skill) throw createError(ErrorCodes.NOT_FOUND, "Skill not found");
			assertExpectedSkillRevision(input.expectedSkillRevision, skill.revision);
			return {
				data: [],
				tools: await reviewSkillConsentRows(
					context,
					organizationId,
					userId,
					skill,
					input.reviewForTedi,
				),
			};
		}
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
		const [live, activeReviewer] = await Promise.all([
			readLiveSkillToolRun(context, input),
			isActiveOwnerOrAdmin(context, input.organizationId, consent.consentedBy),
		]);
		const workflow = (live?.skill.files as Record<string, string> | null)?.[
			"scripts/workflow.ts"
		];
		if (
			!activeReviewer ||
			!live ||
			live.run.skillRevision !== consent.skillRevision ||
			live.run.workflowSourceHash !== consent.workflowSha256 ||
			live.skill.revision !== consent.skillRevision ||
			!workflow ||
			(await sha256Hex(workflow)) !== consent.workflowSha256
		)
			return refused;
		return { consent, accountRevisionDigest: consent.accountRevisionDigest };
	});
