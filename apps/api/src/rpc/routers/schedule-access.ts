import { SESSION_ACTIVITY_RESOURCE } from "@tedix/api-contract/schemas/agent-session-requests";
import { PERSONAL_ORGANISE_OPERATION } from "@tedix/api-contract/utils/provider-capability-profiles";
import {
	reviewedPersonalAccountName,
	effectivePersonalResourceBinding,
	reviewedPersonalResourceReadScopes,
} from "@tedix/api-contract/utils/personal-resource-tool-binding";
import { parseCapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import { listActiveOwnerSkillPersonalResourceDelegations } from "@tedix/db/queries/personal-resource-delegations";
import { getAppToolsBySlugForOrganization } from "@tedix/db/queries/tools/app-tools";
import type {
	OsWorkspaceResourceRow,
	OsWorkspaceRow,
} from "@tedix/db/schema/os-workspaces";
import type { PersonalResourceDelegationRow } from "@tedix/db/schema/personal-resource-delegations";
import type { PersonalDelegationLapse } from "../../services/personal-resource-delegation-authority";
import {
	createPersonalDelegationLapseCheck,
	type PersonalDelegationLapseCheck,
} from "../../services/personal-resource-delegation-lapse";
import { type BaseContext } from "../orpc";
import { personalListsRefusing } from "./connections/consumer-grant-resolution";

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
	const manifest = parseCapabilityManifest(skill.content ?? "");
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
	const declared = Object.entries(manifest.mcp).map(([namespace, toolIds]) => ({
		appSlug: namespace.replace(/_/g, "-").toLowerCase(),
		toolIds,
	}));
	const apps = await getAppToolsBySlugForOrganization(context.db, {
		organizationId,
		tools: declared.flatMap(({ appSlug, toolIds }) =>
			toolIds.map((toolId) => ({ appSlug, toolId })),
		),
	});
	for (const { appSlug, toolIds } of declared) {
		const app = apps.get(appSlug);
		if (!app) continue;
		let need: PersonalAccessNeed | null = null;
		for (const toolId of toolIds) {
			const tool = app.tools.get(toolId);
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

/**
 * The owner's unrevoked, unexpired grants of this skill for this Workspace,
 * newest first: `live` ones a run can use now, and `lapsed` ones that no longer
 * match their account and that only the owner can give again.
 */
export async function ownerSkillGrants(
	context: BaseContext,
	input: {
		organizationId: string;
		ownerUserId: string;
		skill: SkillEntry;
		workspaceId: string;
		providerId?: string;
		/** Shared by callers that look at several skills. */
		check?: PersonalDelegationLapseCheck;
	},
): Promise<{
	live: PersonalResourceDelegationRow[];
	lapsed: {
		row: PersonalResourceDelegationRow;
		reason: PersonalDelegationLapse;
	}[];
}> {
	const live: PersonalResourceDelegationRow[] = [];
	const lapsed: {
		row: PersonalResourceDelegationRow;
		reason: PersonalDelegationLapse;
	}[] = [];
	if (!input.skill.tediId) return { live, lapsed };
	const check =
		input.check ?? createPersonalDelegationLapseCheck(context, input);
	const rows = (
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
	const reasons = await Promise.all(rows.map((row) => check.lapse(row)));
	rows.forEach((row, index) => {
		const reason = reasons[index];
		if (reason) lapsed.push({ row, reason });
		else live.push(row);
	});
	return { live, lapsed };
}

/** The newest lapsed grant of an account the skill has no working grant for. */
export function newestLapse(
	grants: Awaited<ReturnType<typeof ownerSkillGrants>>,
) {
	return grants.lapsed.find(
		({ row }) =>
			!grants.live.some((live) => live.providerId === row.providerId),
	);
}

/**
 * The owner's account this Workspace already uses for what a skill needs: the
 * resource their earlier grant named, else the one account attached here.
 * "several" means the caller must not guess between accounts.
 */
export function chooseAttachedAccount(
	resources: readonly OsWorkspaceResourceRow[],
	input: {
		ownerUserId: string;
		need: Pick<PersonalAccessNeed, "providerId" | "resourceType">;
		preferredResourceId?: string;
	},
): OsWorkspaceResourceRow | "several" | null {
	const own = resources.filter(
		(row) =>
			row.connectionScope === "user" &&
			row.personalOwnerUserId === input.ownerUserId &&
			row.providerId === input.need.providerId &&
			row.connectionInstanceId,
	);
	const exact = own.filter(
		(row) => row.resourceType === input.need.resourceType,
	);
	const earlier = exact.find((row) => row.id === input.preferredResourceId);
	if (earlier) return earlier;
	const candidates = exact.length ? exact : own;
	if (new Set(candidates.map((row) => row.connectionInstanceId)).size > 1)
		return "several";
	return candidates[0] ?? null;
}

/** What the person called the attached account; null when it has no name. */
export async function attachedAccountName(
	check: PersonalDelegationLapseCheck,
	attached: ReturnType<typeof chooseAttachedAccount>,
): Promise<string | null> {
	if (!attached || attached === "several" || !attached.connectionInstanceId)
		return null;
	const account = await check.account(
		attached.connectionInstanceId,
		attached.providerId,
	);
	// An adopted default sign-in is labelled with the provider's bare subject.
	return account && account.label !== account.tokenSub ? account.label : null;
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

/** The owner's account lists that still stop this skill despite its grant. */
export async function grantBlockedBy(
	context: BaseContext,
	grant: PersonalResourceDelegationRow,
	skill: SkillEntry,
) {
	// Session activity has no connected account, so no list limits it.
	if (grant.providerId === SESSION_ACTIVITY_RESOURCE.providerId) return [];
	return personalListsRefusing(
		context,
		{
			organizationId: grant.organizationId,
			providerId: grant.providerId,
			connectionInstanceId: grant.connectionInstanceId,
			personalUserId: grant.ownerUserId,
		},
		{ tediId: skill.tediId, skill: { id: skill.id, revision: skill.revision } },
	);
}
