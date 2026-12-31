import { repeatText, tediRepeat } from "@tedix/api-contract/utils/task-repeat";
import { repeatOccurrence } from "@tedix/db/queries/work-items/repeating-tasks";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import type { WorkItem } from "@tedix/db/schema/work-items";
import type { BaseContext } from "../../orpc";
import {
	isStartedByPerson,
	resolveKernelConversationOrigin,
} from "../kernel/conversation-origin";

import type { ProposalStartReceipt } from "./proposal-start";

type Tedi = { id: string; name: string };
type RosterTedi = Awaited<ReturnType<typeof getTedisByOrganization>>[number];

/** A person may give a task to the organization's active tedis and their own. */
const mayDoTaskFor = (tedi: RosterTedi, userId: string | undefined) =>
	tedi.status === "active" &&
	(tedi.scope !== "personal" ||
		(userId !== undefined && tedi.ownerUserId === userId));

const ownerCandidate = (tedi: RosterTedi) => ({
	id: tedi.id,
	slug: tedi.slug,
	name: tedi.name,
	displayName: tedi.displayName,
	createdAt: tedi.createdAt,
	operator:
		tedi.mcpCapabilityProfile === "org_admin" ||
		tedi.mcpCapabilityProfile === "platform_admin",
});

/**
 * The tedis this person may give a task to, and the one that does a task for
 * plain "Tedi" when they accept it: the same choice `proposalTedi` makes.
 */
export async function taskTedis(
	context: BaseContext,
	orgId: string,
	userId: string | undefined,
): Promise<{ defaultTediId: string | null; data: Tedi[] }> {
	const { defaultFactoryOwner } =
		await import("../../../services/factory-owner");
	const candidates = (await getTedisByOrganization(context.db, orgId))
		.filter((tedi) => mayDoTaskFor(tedi, userId))
		.map(ownerCandidate);
	return {
		defaultTediId: defaultFactoryOwner(candidates)?.id ?? null,
		data: candidates
			.map((tedi) => ({ id: tedi.id, name: tedi.displayName || tedi.name }))
			.sort((a, b) => a.name.localeCompare(b.name)),
	};
}

/** A UUID derived from a seed, so a retried start reuses its Home run. */
export async function seededUuid(seed: string): Promise<string> {
	const digest = new Uint8Array(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed)),
	);
	digest[6] = (digest[6]! & 0x0f) | 0x80;
	digest[8] = (digest[8]! & 0x3f) | 0x80;
	const hex = [...digest.slice(0, 16)]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Work acceptance accepts only the assigned ID or, for generic Tedi, the
 * default available to the person. An inbox proposal can offer a name or slug
 * as a hint and fall back to the default.
 */
export async function proposalTedi(
	context: BaseContext,
	orgId: string,
	wanted: string | undefined,
	acceptingUserId?: string,
): Promise<Tedi | null> {
	const { defaultFactoryOwner } =
		await import("../../../services/factory-owner");
	const candidates = (await getTedisByOrganization(context.db, orgId))
		.filter((tedi) => !acceptingUserId || mayDoTaskFor(tedi, acceptingUserId))
		.map(ownerCandidate);
	if (acceptingUserId && wanted) {
		const assigned = candidates.find((tedi) => tedi.id === wanted);
		return assigned
			? { id: assigned.id, name: assigned.displayName || assigned.name }
			: null;
	}
	const key = wanted?.trim().toLowerCase();
	const named = key
		? candidates.find(
				(t) =>
					t.id.toLowerCase() === key ||
					t.slug.toLowerCase() === key ||
					t.name.toLowerCase() === key ||
					(t.displayName ?? "").toLowerCase() === key,
			)
		: undefined;
	const pick = named ?? defaultFactoryOwner(candidates);
	return pick ? { id: pick.id, name: pick.displayName || pick.name } : null;
}

/** Agents and runners start their own Work; a person's choice starts a tedi. */
export function personStartsTedi(
	context: BaseContext,
	actor: { type: string },
): boolean {
	return (
		actor.type === "user" &&
		isStartedByPerson(context) &&
		!context.ownerHostSessionId &&
		resolveKernelConversationOrigin(context) === "human"
	);
}

/**
 * Start the tedi a person gave accepted Work to, whether they chose it before
 * accepting or afterwards. Callers check `personStartsTedi` first.
 */
export async function startAssignedTedi(
	context: BaseContext,
	item: WorkItem,
	actor: { id: string },
	/** Set when a repeating task may no longer be started, in words for people. */
	refusal?: string,
	/** The task was reopened: an earlier start of it does not count. */
	reopened?: boolean,
): Promise<ProposalStartReceipt | undefined> {
	if (
		item.disposition !== "accepted" ||
		item.executorType !== "tedi" ||
		!item.executorId ||
		item.dispatchState === "held"
	)
		return;
	// A repeating task waits for its day, when the scheduled job starts it.
	const repeats = tediRepeat(item);
	const day = repeatOccurrence(item);
	if (
		repeats &&
		(!day ||
			repeats.paused ||
			!item.startAt ||
			Date.parse(item.startAt) > Date.now())
	)
		return;
	const { startAcceptedProposal } = await import("./proposal-start");
	return startAcceptedProposal(context, {
		refusal,
		...(reopened ? { reopenedVersion: item.version } : {}),
		...(repeats && day
			? { occurrence: { day, rule: repeatText(repeats.repeat) } }
			: {}),
		orgId: item.orgId,
		workItemId: item.id,
		responder: { type: "user", id: actor.id },
		acceptedVersion: item.version,
		start: {
			kind: "delegate",
			...(item.executorId === "tedi" ? {} : { tedi: item.executorId }),
			brief: [
				item.title,
				item.description,
				item.acceptanceContract?.doneLooksLike &&
					`Done when: ${item.acceptanceContract.doneLooksLike}`,
			]
				.filter(Boolean)
				.join("\n\n"),
		},
	});
}

export function osLink(context: BaseContext, path: string): string {
	const base = (context.env as { OS_URL?: string }).OS_URL;
	return base && /^https?:\/\//.test(base)
		? `${base.replace(/\/+$/, "")}${path}`
		: path;
}
