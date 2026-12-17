import type { DecisionContext } from "@tedix/api-contract/schemas/decision-graph";

const MONTHS = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
];

function formatDay(iso: string) {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return "an earlier date";
	const day = `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
	const year = date.getUTCFullYear();
	return year === new Date().getUTCFullYear() ? day : `${day} ${year}`;
}

function quote(note: string | null | undefined) {
	const text = note?.replace(/\s+/g, " ").replace(/"/g, "'").trim();
	if (!text) return null;
	return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

function plural(count: number, one: string, many: string) {
	return count === 1 ? `1 ${one}` : `${count} ${many}`;
}

/** One plain-English line, e.g. `You decided this on 20 Oct: "…" → …`. */
export function explainChain(context: DecisionContext): string {
	const parts: string[] = [];
	if (context.priorDecision) {
		const { edge } = context.priorDecision;
		const note = quote(edge.note);
		const verb = edge.kind === "card_answers" ? "answered" : "decided";
		parts.push(
			`You ${verb} this on ${formatDay(edge.occurredAt)}${note ? `: "${note}"` : ""}`,
		);
	}
	const work = context.chain.find(
		(step) => step.edge.kind === "card_from_work",
	);
	if (work) {
		const note = quote(work.edge.note);
		parts.push(note ? `from Work "${note}"` : "from a Work item");
	}
	const objective = quote(context.objective?.title);
	if (objective) parts.push(`serves ${objective}`);
	const evidence = context.chain.find((step) => step.edge.kind === "evidence");
	if (evidence) parts.push(quote(evidence.edge.note) ?? "evidence attached");
	const involved = context.chain
		.filter((step) => step.edge.kind === "involves")
		.map((step) => quote(step.edge.note))
		.filter((note): note is string => Boolean(note))
		.slice(0, 2);
	if (involved.length > 0) parts.push(`involves ${involved.join(", ")}`);
	if (context.supersededBy) parts.push("replaced by a newer card");
	if (context.duplicates.length > 0) {
		parts.push(
			`same as ${plural(context.duplicates.length, "other card", "other cards")}`,
		);
	}
	const waiting = Math.max(context.blocksCount, context.blocksReach ?? 0);
	if (waiting > 0) {
		const line =
			waiting === 1 ? "1 item waits on this" : `${waiting} items wait on this`;
		parts.push(
			waiting > context.blocksCount
				? `${line} (${context.blocksCount} directly)`
				: line,
		);
	}
	if (parts.length === 0) return "No earlier decision or linked Work found.";
	const line = parts.join(" → ");
	return line.charAt(0).toUpperCase() + line.slice(1);
}
