import type { FactoryScoreboardEntry } from "@tedix/api-contract/contracts/projects";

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

export function factoryHref(
	row: Pick<FactoryScoreboardEntry, "kind" | "id">,
): string {
	return row.kind === "blueprint" ? "/blueprints" : `/skills/${row.id}/runs`;
}
