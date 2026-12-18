import { OsDerivedAccessEnvelopeSchema } from "@tedix/api-contract/schemas/os-collaboration";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	constrainPersonalResourceToolArguments,
	effectivePersonalResourceBinding,
	reviewedPersonalResourceReadScopes,
} from "@tedix/api-contract/utils/personal-resource-tool-binding";
import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import { getToolByAppAndToolIdForOrganization } from "@tedix/db/queries/tools/app-tools";
import {
	authorizePersonalResourceDelegation,
	resolvePersonalResourceDelegatedCredential,
} from "../../../services/personal-resource-delegation-run";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";

/**
 * Resolve the owner's personal credential that a background run's admitted
 * resource-access envelope grants for this provider. Returns null when the
 * run's envelope names no personal source for the provider, so the caller
 * falls through to the ordinary credential chain.
 */
export async function resolveAdmittedPersonalResourceCredential(
	context: BaseContext,
	input: {
		tediId: string;
		providerId: string;
		connectionInstanceId?: string;
		scopes?: string[];
		delegatedToolUse?: { appId: string; arguments: JsonValue };
	},
	organizationId: string,
) {
	const backgroundRunId = context.headers.get("X-Tedix-Skill-Run-Id");
	const backgroundRun = backgroundRunId
		? await getSkillRun(
				context.db,
				backgroundRunId,
				organizationId,
				context.env.ENVIRONMENT,
			)
		: null;
	const envelope = OsDerivedAccessEnvelopeSchema.safeParse(
		backgroundRun?.resourceAccessEnvelope,
	);
	const personalSources = envelope.success
		? envelope.data.sources.filter(
				(source) =>
					source.connectionScope === "user" &&
					source.providerId === input.providerId,
			)
		: [];
	if (!personalSources.length) return null;
	const toolId = context.headers.get("X-Tedix-Mcp-Tool-Id");
	if (
		!input.delegatedToolUse ||
		!toolId ||
		context.tediId !== input.tediId ||
		!backgroundRun?.skillRevision
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Personal credential use requires the exact admitted provider arguments",
		);
	const tool = await getToolByAppAndToolIdForOrganization(context.db, {
		organizationId,
		appId: input.delegatedToolUse.appId,
		toolId,
	});
	if (!tool?.enabled)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The provider tool is not installed and enabled in this organization",
		);
	let matched;
	try {
		matched = constrainPersonalResourceToolArguments({
			binding: effectivePersonalResourceBinding(
				input.providerId,
				tool.config?.mcpToolName,
				tool.config?.personalResourceBinding,
			),
			arguments: input.delegatedToolUse.arguments,
			sources: personalSources,
			providerId: input.providerId,
			toolId,
			providerToolName:
				typeof tool.config?.mcpToolName === "string"
					? tool.config.mcpToolName
					: undefined,
		});
	} catch {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Unknown or escaping personal-resource provider arguments",
		);
	}
	const uses = matched.sources.map((source) => ({
		delegationId: source.delegationId!,
		tediId: input.tediId,
		skillId: backgroundRun.skillId,
		skillRevision: backgroundRun.skillRevision!,
		workspaceId: source.workspaceId,
		resourceId: source.workspaceResourceId,
		providerId: source.providerId,
		connectionInstanceId: source.connectionInstanceId!,
		providerResourceId: source.providerResourceId,
		operation: matched.operation,
		toolId,
		requiredScopes:
			reviewedPersonalResourceReadScopes(
				input.providerId,
				tool.config?.mcpToolName,
			) ??
			input.scopes ??
			source.requiredScopes,
	}));
	if (
		input.connectionInstanceId &&
		uses.some((use) => use.connectionInstanceId !== input.connectionInstanceId)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The requested named account differs from the admitted provider resources",
		);
	for (const use of uses)
		await authorizePersonalResourceDelegation(context, use);
	const resolved = await resolvePersonalResourceDelegatedCredential(
		context,
		uses[0]!,
	);
	for (const use of uses)
		await authorizePersonalResourceDelegation(context, use);
	return {
		accessToken: resolved.accessToken,
		scopes: resolved.delegation.requiredScopes,
		selectedCredential: {
			scope: "user" as const,
			organizationId,
			providerId: resolved.delegation.providerId,
			userId: resolved.delegation.ownerUserId,
			connectionInstanceId: resolved.delegation.connectionInstanceId,
		},
	};
}
