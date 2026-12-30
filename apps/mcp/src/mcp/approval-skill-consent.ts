import { isExternalSkillWrite } from "@tedix/api-contract/utils/skill-tool-policy";
import { sanitizeToolName } from "@cloudflare/codemode";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { SelectedConnectionCredential } from "@tedix/api-contract/schemas/connection-credentials";
import { requiresSeparatePlatformApproval } from "./approval-automatic-checks";
import { readExpectedAnnotationsFromMeta } from "./annotation-enforcement";
import type { classifyApproval } from "./approval-classify";
import type { AppTool } from "./server-context";
import {
	approvalFailure,
	emitGovernanceAuditEvent,
	reportApprovalEvidence,
	type ApprovalContext,
	type ApprovalTool,
	type DestructiveApprovalOptions,
} from "./governance";
import { skillCallApproval } from "./approval-skill-call";
import { boundedStep } from "./phase-timings";
import {
	resolveSkillToolConsentMount,
	skillToolConsentMount,
} from "./skill-tool-consent-mount";

type SkillCallApproval = ReturnType<typeof skillCallApproval>;

export type SkillConsentCredential = Extract<
	SelectedConnectionCredential,
	{ scope: "tenant" }
> & {
	accountRevisionDigest: string;
	revalidateSkillConsent: () => Promise<boolean>;
};

export async function checkSkillToolConsent(
	agent: ApprovalContext,
	tool: ApprovalTool,
	classification: ReturnType<typeof classifyApproval>,
	options: DestructiveApprovalOptions | undefined,
	organizationApproval: () => Promise<CallToolResult | null>,
	checkSensitiveLatch: () => Promise<CallToolResult | null>,
	/** Receives the way to ask a person, for when no other gate allows the call. */
	offerApproval?: (park: SkillCallApproval["park"]) => void,
): Promise<CallToolResult | null | undefined> {
	const caller = classification.workflowCaller;
	const { appSlug, appId, env } = agent;
	const organizationId = agent.app?.organizationId;
	const resolve = agent.apiClient?.mcpGovernance?.resolveSkillToolConsent;
	const toolId = tool.toolId.split("__").at(-1);
	const external = isExternalSkillWrite(tool);
	const asserted = readExpectedAnnotationsFromMeta(options?.extra?._meta);
	if (
		caller?.authType !== "service" ||
		caller.kernel ||
		!caller.skillRunId ||
		!caller.skillId ||
		!caller.tediId ||
		caller.workflowExecutionEpoch === undefined ||
		!organizationId ||
		caller.organizationId !== organizationId ||
		!appSlug ||
		!appId ||
		!env ||
		!resolve ||
		typeof toolId !== "string" ||
		(!external && tool.config?.transport !== "mcp") ||
		(external &&
			(classification.risk === "high_impact_write" ||
				classification.annotations?.destructiveHint === true ||
				classification.annotations?.readOnlyHint === true ||
				tool.publicEgress === true)) ||
		(classification.annotations?.destructiveHint !== true &&
			(asserted === null ||
				asserted === "malformed" ||
				asserted.destructive !== true)) ||
		options?.tenantPolicyCandidate?.effect.disposition === "ask" ||
		options?.nativePolicyCandidate?.effect.disposition === "ask" ||
		requiresSeparatePlatformApproval(
			agent,
			tool,
			"tenant",
			external ? undefined : "always",
		)
	)
		return undefined;

	const namespace = sanitizeToolName(appSlug);
	const method = sanitizeToolName(toolId);
	const sourceAppId =
		typeof tool.config?._sourceAppId === "string"
			? tool.config._sourceAppId
			: appId;
	const noConsent = () =>
		approvalFailure(
			`Action "${tool.toolId}" requires approval. The skill revision or its connection does not have current consent for this write.`,
		);
	try {
		const mount =
			external || classification.annotations?.destructiveHint === true
				? await skillToolConsentMount(
						tool as AppTool,
						appId,
						sourceAppId,
						toolId,
					)
				: null;
		const input = {
			organizationId,
			runId: caller.skillRunId,
			executionEpoch: caller.workflowExecutionEpoch,
			skillId: caller.skillId,
			tediId: caller.tediId,
			appSlug,
			toolId,
			namespace,
			method,
			mountDigest: mount?.mountDigest ?? null,
		};
		const decision = await boundedStep(agent, "skill_tool_consent", () =>
			resolve(input),
		);
		const { consent, accountRevisionDigest } = decision;
		if (
			!consent ||
			!mount ||
			!accountRevisionDigest ||
			!options?.onSkillConsentVerified
		) {
			// HTTP calls require standing consent. A one-off replay cannot pin their account.
			if (external) return consent ? noConsent() : undefined;
			const approval = skillCallApproval(
				agent,
				tool,
				options,
				{ ...input, mountDigest: mount?.mountDigest },
				checkSensitiveLatch,
			);
			const resumed = await approval.resume();
			if (resumed !== undefined) return resumed;
			// Standing consent that no longer applies ends here; a call that
			// never had one may still pass a gate configured for the tool.
			if (consent) return (await approval.park()) ?? noConsent();
			offerApproval?.(approval.park);
			return undefined;
		}
		const blocked =
			(await organizationApproval()) ?? (await checkSensitiveLatch());
		if (blocked) return blocked;

		options.onSkillConsentVerified({
			organizationId,
			providerId: mount.providerId,
			scope: "tenant",
			connectionInstanceId: mount.connectionInstanceId,
			accountRevisionDigest,
			revalidateSkillConsent: async () => {
				try {
					const fresh = await resolveSkillToolConsentMount({
						env,
						organizationId,
						rootAppId: appId,
						mountedToolId: tool.toolId,
						sourceToolId: toolId,
					});
					if (fresh?.mountDigest !== mount.mountDigest) return false;
					const current = await resolve(input);
					return (
						current.consent?.id === consent.id &&
						current.accountRevisionDigest === accountRevisionDigest
					);
				} catch {
					return false;
				}
			},
		});
		const reason = `Standing consent for skill revision ${consent.skillRevision}`;
		reportApprovalEvidence(options, {
			kind: "durable_grant",
			approverId: consent.consentedBy,
			approvedAt: consent.consentedAt,
			singleUse: false,
			policy: { ruleId: consent.id },
			reason,
		});
		emitGovernanceAuditEvent(agent, tool, "grant_approved", reason, {
			grantId: consent.id,
			consentedBy: consent.consentedBy,
			skillId: consent.skillId,
			skillRevision: consent.skillRevision,
			skillRunId: caller.skillRunId,
		});
		return null;
	} catch {
		return noConsent();
	}
}
