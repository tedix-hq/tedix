import { SESSION_ACTIVITY_RESOURCE } from "@tedix/api-contract/schemas/agent-session-requests";
import { PERSONAL_ORGANISE_OPERATION } from "@tedix/api-contract/utils/provider-capability-profiles";
import {
	reviewedPersonalAccountName,
	effectivePersonalResourceBinding,
	reviewedPersonalResourceReadScopes,
} from "@tedix/api-contract/utils/personal-resource-tool-binding";
import { parseCapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";
import { getAppBySlugForOrg } from "@tedix/db/queries/apps";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import { listActiveOwnerSkillPersonalResourceDelegations } from "@tedix/db/queries/personal-resource-delegations";
import { getToolByAppAndToolIdForOrganization } from "@tedix/db/queries/tools/app-tools";
import type { OsWorkspaceRow } from "@tedix/db/schema/os-workspaces";
import { type BaseContext } from "../orpc";

type SkillEntry = NonNullable<Awaited<ReturnType<typeof getSkillEntry>>>;

export function parseMetadata(value: string): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(value);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

/** The member who owns the Workspace, when the caller is that person signed in. */
export function signedInOwner(
	context: BaseContext,
	workspace: OsWorkspaceRow,
): string | null {
	const sub =
		context.authType === "user" && !context.tediId ? context.user?.sub : null;
	if (!sub) return null;
	const owner =
		workspace.visibility === "private"
			? workspace.ownerUserId
			: workspace.createdByKind === "user"
				? workspace.createdById
				: null;
	return owner === sub ? sub : null;
}

interface PersonalAccessNeed {
	providerId: string;
	providerName: string;
	resourceType: string;
	/** Every declared tool with a reviewed binding, and its operation. */
	tools: { toolId: string; operation: string }[];
	requiredScopes: string[];
}

function stringArray(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string")
		: [];
}

export function toolIdsFor(
	need: PersonalAccessNeed,
	operations: readonly string[],
) {
	return need.tools
		.filter((tool) => operations.includes(tool.operation))
		.map((tool) => tool.toolId);
}

/**
 * What the skill declares it does with its owner's personal account: the
 * tools in its manifest whose installed tool uses a personal connection and
 * whose binding (the tool's own, else the server-reviewed one) acts on the
 * connected account, with the operation each one needs (read, or modify for
 * organising). An explicit provider selects that account in a multi-source skill.
 */
export async function personalAccessNeed(
	context: BaseContext,
	organizationId: string,
	skill: SkillEntry,
	requestedProviderId?: string,
): Promise<PersonalAccessNeed | null> {
	const manifest = parseCapabilityManifest(
		(skill.files as Record<string, string> | null)?.["SKILL.md"] ??
			skill.content ??
			"",
	);
	if (
		(!requestedProviderId ||
			requestedProviderId === SESSION_ACTIVITY_RESOURCE.providerId) &&
		Object.values(manifest.mcp)
			.flat()
			.includes(SESSION_ACTIVITY_RESOURCE.toolId)
	)
		return {
			providerId: SESSION_ACTIVITY_RESOURCE.providerId,
			providerName: "session activity",
			resourceType: SESSION_ACTIVITY_RESOURCE.resourceType,
			tools: [{ toolId: SESSION_ACTIVITY_RESOURCE.toolId, operation: "read" }],
			requiredScopes: [],
		};
	for (const [namespace, toolIds] of Object.entries(manifest.mcp)) {
		const app = await getAppBySlugForOrg(
			context.db,
			namespace.replace(/_/g, "-"),
			organizationId,
		);
		if (!app) continue;
		let need: PersonalAccessNeed | null = null;
		for (const toolId of toolIds) {
			const tool = await getToolByAppAndToolIdForOrganization(context.db, {
				organizationId,
				appId: app.id,
				toolId,
			});
			const config = (tool?.enabled ? tool.config : null) ?? {};
			const auth = config.auth as Record<string, unknown> | undefined;
			const providerId = auth?.connectionId;
			if (
				typeof providerId !== "string" ||
				(requestedProviderId !== undefined &&
					providerId !== requestedProviderId) ||
				(auth?.credentialScope ?? auth?.scope) !== "user"
			)
				continue;
			const binding = effectivePersonalResourceBinding(
				providerId,
				config.mcpToolName,
				config.personalResourceBinding,
			);
			if (
				!binding ||
				!("target" in binding) ||
				(binding.operation !== "read" &&
					binding.operation !== PERSONAL_ORGANISE_OPERATION)
			)
				continue;
			if (need && need.providerId !== providerId) continue;
			need ??= {
				providerId,
				providerName: reviewedPersonalAccountName(providerId) ?? app.name,
				resourceType: binding.resourceType,
				tools: [],
				requiredScopes: [],
			};
			need.tools.push({ toolId, operation: binding.operation });
			need.requiredScopes = [
				...new Set([
					...need.requiredScopes,
					...(reviewedPersonalResourceReadScopes(
						providerId,
						config.mcpToolName,
					) ?? stringArray(auth?.scopes)),
				]),
			].sort();
		}
		if (need) return need;
	}
	return null;
}

/** The newest of the owner's active grants of this skill for this Workspace and provider. */
export async function ownerSkillGrants(
	context: BaseContext,
	input: {
		organizationId: string;
		ownerUserId: string;
		skill: SkillEntry;
		workspaceId: string;
		providerId?: string;
	},
) {
	if (!input.skill.tediId) return [];
	return (
		await listActiveOwnerSkillPersonalResourceDelegations(context.db, {
			organizationId: input.organizationId,
			ownerUserId: input.ownerUserId,
			tediId: input.skill.tediId,
			skillId: input.skill.id,
			now: new Date().toISOString(),
		})
	).filter(
		(row) =>
			row.workspaceId === input.workspaceId &&
			(!input.providerId || row.providerId === input.providerId),
	);
}

export function sameSet(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && b.every((value) => a.includes(value));
}

/** The signed-in person themself, never a worker acting for them. */
export function signedInPerson(context: BaseContext): string | null {
	return context.authType === "user" && !context.tediId
		? (context.user?.sub ?? null)
		: null;
}
