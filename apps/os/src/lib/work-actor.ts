import type { WorkActorReference } from "@tedix/api-contract/schemas/os-work-actor";
import { PersonalAgentContributionSchema } from "@tedix/api-contract/schemas/personal-agent-inbound";
import { personalAgentActorFields } from "@tedix/api-contract/utils/activity-feed";

export interface ActorProfile {
	name: string;
	image?: string | null;
	for?: ActorProfile;
	personalAgent?: boolean;
	browserAgent?: boolean;
}
export type ActorDirectory = ReadonlyMap<string, ActorProfile>;

export function resolveWorkContributor(
	ref: WorkActorReference | undefined,
	fallback: string,
	directory: ActorDirectory,
) {
	if (!ref?.contributor) return resolveWorkActor(ref, fallback, directory);
	const contributor = ref.contributor;
	const represented = directory.get(
		`user:${contributor.representedUserId}`,
	) ?? { name: `User ${contributor.representedUserId}` };
	return {
		name: contributor.displayName,
		image: contributor.imageUrl,
		represented,
		harness: undefined,
		label: `${contributor.displayName} for ${represented.name}`,
	};
}

export function sessionHarness(harness: unknown, sessionKey?: string | null) {
	if (typeof harness === "string" && harness) return harness;
	// Historical attempts retain the server-stamped <harness>:<session> key.
	return sessionKey?.split(":")[0] ?? null;
}
export function workActorReference(
	type: string,
	id: string | null | undefined,
	metadata: Record<string, unknown> | null = {},
	sessionKey?: string | null,
): WorkActorReference {
	return {
		type,
		id,
		harness: sessionHarness(
			metadata?.agentHarness ?? metadata?.host,
			sessionKey ??
				(typeof metadata?.agentSession === "string"
					? metadata.agentSession
					: null),
		),
	};
}
/**
 * Who raised a decision. Only the intake service stamps a personal agent's
 * contribution, so a contribution in any other creator's metadata is ignored.
 */
export function interactionActorReference(
	request: {
		creatorType: string;
		creatorId: string;
		creatorSessionId?: string | null;
		metadata?: unknown;
	},
	harness?: string | null,
): WorkActorReference {
	const base = workActorReference(
		request.creatorType,
		request.creatorId,
		{ agentHarness: harness },
		request.creatorSessionId,
	);
	const metadata = request.metadata as Record<string, unknown> | undefined;
	const contribution =
		request.creatorType === "system"
			? PersonalAgentContributionSchema.safeParse(
					metadata?.personalAgentContribution,
				)
			: undefined;
	return contribution?.success
		? { ...base, ...personalAgentActorFields(contribution.data) }
		: base;
}

/** "Local agents (ada@laptop.test)" names the agents, not the machine. */
const withoutMachine = (name: string) =>
	name.replace(/\s*\([^()\s]+@[^()\s]+\)\s*$/, "") || name;

export function resolveWorkActor(
	ref: WorkActorReference | undefined,
	fallback: string,
	directory: ActorDirectory,
) {
	const profile = ref?.id ? directory.get(`${ref.type}:${ref.id}`) : undefined;
	const personalAgent =
		ref?.type === "external_agent" && profile?.personalAgent;
	const harness:
		| "codex"
		| "claude-code"
		| "cursor"
		| "antigravity"
		| "devin"
		| "opencode"
		| undefined =
		ref?.type === "external_agent" &&
		!personalAgent &&
		!profile?.browserAgent &&
		(ref.harness === "codex" ||
			ref.harness === "claude-code" ||
			ref.harness === "cursor" ||
			ref.harness === "antigravity" ||
			ref.harness === "devin" ||
			ref.harness === "opencode")
			? ref.harness
			: undefined;
	const name =
		harness === "opencode"
			? "OpenCode"
			: harness === "antigravity"
				? "Antigravity"
				: harness === "cursor"
					? "Cursor"
					: harness === "devin"
						? "Devin"
						: harness === "codex"
							? "Codex"
							: harness === "claude-code"
								? "Claude Code"
								: withoutMachine(
										profile?.name ??
											(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:\s|$)/i.test(
												fallback,
											)
												? "Agent"
												: fallback),
									);
	const represented =
		personalAgent || profile?.browserAgent || harness
			? profile?.for
			: undefined;
	return {
		name,
		harness,
		image: harness ? undefined : profile?.image,
		represented,
		label: represented
			? profile?.browserAgent
				? `${name} (agent for ${represented.name})`
				: `${name} for ${represented.name}`
			: name,
	};
}
