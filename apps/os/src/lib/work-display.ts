import type { FactoryScoreboardEntry } from "@tedix/api-contract/contracts/projects";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { WORK_EXECUTOR_LABELS } from "@tedix/api-contract/utils/work-executor-label";
import { OS_COPY } from "@/shared/os-copy";
import { germanCopy } from "@/shared/os-copy-de";
import { isLocalSession } from "./local-inference";

export type PrincipalNames = ReadonlyMap<string, string>;

/**
 * The accountable owner's display name, resolved from the `type:id` name map
 * (people by Descope user id, tedis by id). Opaque identifiers stay hidden
 * while names load or when the reader cannot list members.
 */
export function workOwnerName(
	type: string | null | undefined,
	id: string | null,
	names?: PrincipalNames,
): string {
	return workOwnerLabel(type, id, names) ?? OS_COPY.work.ownerUnavailable;
}

/** The owner label when it can be shown without a fallback. */
export function workOwnerLabel(
	type: string | null | undefined,
	id: string | null,
	names?: PrincipalNames,
): string | undefined {
	if (!id) return OS_COPY.work.unassigned;
	return type
		? names?.get(`${type}:${id}`)
		: (names?.get(`user:${id}`) ??
				names?.get(`tedi:${id}`) ??
				names?.get(`external_agent:${id}`));
}

const workStatusWords: Record<string, string> = {
	attempt: "run",
	attempts: "runs",
	executor: "assigned agent",
	executors: "assigned agents",
	lane: "runner",
	lanes: "runners",
	disposition: "status",
	evidence: "supporting records",
};

/** Translate terms in system-generated Work status messages for display. */
export function workStatusDetail(detail: string): string {
	if (isLocalSession())
		detail = detail.replace(
			"Someone asked to stop this run. Choose a runner to start the task again.",
			germanCopy(
				"The run was stopped. To try again, choose Start again or assign an agent.",
				"Der Lauf wurde gestoppt. Starte ihn erneut oder weise einen Agenten zu.",
			),
		);
	return detail
		.replace(/\b([Aa])n (?=attempt\b)/gi, "$1 ")
		.replace(/\s+with (?:tedix )?work attempt-grant [\w-]+(?=\.|$)/g, "")
		.replace(/\bmaxAttempts\b/g, "the run limit")
		.replace(
			/\b(?:attempts?|executors?|lanes?|disposition|evidence)\b/gi,
			(word, offset: number, message: string) => {
				const plain = workStatusWords[word.toLowerCase()] ?? word;
				const startsSentence =
					offset === 0 || /[.!?]\s+$/.test(message.slice(0, offset));
				return startsSentence
					? plain.charAt(0).toUpperCase() + plain.slice(1)
					: plain;
			},
		);
}

export function workExternalAgentName(principal: {
	key: string;
	displayName: string;
}): string {
	return isLocalSession() && principal.key.startsWith("owner-host-")
		? "Agents on this Mac"
		: principal.displayName;
}

/**
 * Text for a principal: the person's, tedi's or agent's name when known,
 * otherwise only the kind ("Tedi"). Never the raw `type:uuid` pair.
 */
export function workPrincipalTooltip(
	type: string | undefined,
	id: string | null | undefined,
	names?: ReadonlyMap<string, string>,
): string {
	const known = names?.get(`${type}:${id}`);
	if (known) return known;
	if (!type) return "Unknown";
	const kind = type === "external_agent" ? "agent" : type;
	return `${kind.charAt(0).toUpperCase()}${kind.slice(1).replaceAll("_", " ")}`;
}

/** The app on this Mac starts only a named agent, so "any" there means nobody. */
export const nobodyChosen = (
	item: Pick<WorkItem, "executorType" | "executorId">,
): boolean =>
	!item.executorType ||
	!item.executorId ||
	(isLocalSession() && item.executorId === "any-local");

/** The one tedi on a task. A task for "Tedi" gets a named one once it starts. */
export const workTediId = (
	item: Pick<WorkItem, "executorType" | "executorId">,
	attempt?: { executorType: string; executorId: string | null },
): string | null => {
	if (item.executorType !== "tedi") return null;
	if (item.executorId !== "tedi") return item.executorId;
	return attempt?.executorType === "tedi" && attempt.executorId !== "tedi"
		? attempt.executorId
		: null;
};

/** Who does the task: the person, tedi or app by name, or null while nobody is chosen. */
export function workDoerName(
	item: Pick<
		WorkItem,
		| "executorType"
		| "executorId"
		| "accountableOwnerType"
		| "accountableOwnerId"
	>,
	names: PrincipalNames,
	attempt?: Parameters<typeof workTediId>[1],
): string | null {
	const { executorType } = item;
	const executorId = workTediId(item, attempt) ?? item.executorId;
	if (!executorType || !executorId || nobodyChosen(item)) return null;
	if (executorType === "human") {
		// A task for "a person" belongs to the person who owns it.
		const person =
			executorId !== "human"
				? executorId
				: item.accountableOwnerType === "user"
					? item.accountableOwnerId
					: null;
		return person
			? (names.get(`user:${person}`) ?? "The assigned person")
			: null;
	}
	const known = names.get(`${executorType}:${executorId}`);
	if (known) return known;
	const app = Object.entries(WORK_EXECUTOR_LABELS).find(
		([key]) => key === executorId,
	);
	return app?.[1] ?? workPrincipalTooltip(executorType, executorId, names);
}

export function factoryHref(
	row: Pick<FactoryScoreboardEntry, "kind" | "id">,
): string {
	return row.kind === "blueprint" ? "/blueprints" : `/skills/${row.id}/runs`;
}
