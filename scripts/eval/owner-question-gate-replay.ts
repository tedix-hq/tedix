/**
 * Replays an exported owner inbox through the Work question gate and reports
 * who would answer each request. Offline: it reads a tab-separated export and
 * prints JSON; it never reads or writes Tedix.
 *
 *   bun scripts/eval/owner-question-gate-replay.ts <export.tsv>
 *
 * Export columns: request id, Work id, kind (q/i/h/c), creator type
 * (s/u/e/t for system, user, external agent, tedi), source or schema,
 * decision kind ("A" prefix when the request carries an approval operation),
 * and the ask's text. A run-blocker row's text starts with "Answer| " or
 * "Decide| " followed by the blocker question.
 */
import { readFileSync } from "node:fs";
import {
	isEvidenceCheckQuestion,
	isRoutineWorkQuestion,
	needsHumanWorkAttention,
	ownerOnlyAskClass,
	type OwnerOnlyAskClass,
} from "../../packages/api-contract/src/utils/human-only-ask";

export type ReplayRow = {
	id: string;
	workItemId: string | null;
	kind: string;
	creator: string;
	source: string;
	decision: string;
	text: string;
};

export type ReplayRoute = {
	id: string;
	route: "owner" | "answerer" | "no_request";
	answerer:
		| "owner"
		| "verification_delegate"
		| "dispatcher"
		| "owner_unchanged";
	ownerClass: OwnerOnlyAskClass | null;
	reason: string;
	duplicateOf: string | null;
};

export function parseExport(text: string): ReplayRow[] {
	return text
		.split("\n")
		.filter((line) => line.trim())
		.map((line) => {
			const [id, work, kind, creator, source, decision, ...rest] =
				line.split("\t");
			return {
				id: id ?? "",
				workItemId: work && work !== "-" ? work : null,
				kind: kind ?? "",
				creator: creator ?? "",
				source: source ?? "-",
				decision: decision ?? "",
				text: rest.join(" ").trim(),
			};
		});
}

/** The same decision the create paths and the run-blocker gate make. */
export function routeRow(row: ReplayRow): Omit<ReplayRoute, "duplicateOf"> {
	const runBlock = /^(Answer|Decide)\| /.exec(row.text);
	const question = runBlock ? row.text.slice(runBlock[0].length) : row.text;
	const metadata: Record<string, unknown> = {
		...(row.decision.startsWith("A") ? { approvalOperation: "replay" } : {}),
		...(row.decision.replace(/^A/, "") === "approval"
			? { decisionDeck: { kind: "approval" } }
			: {}),
	};
	if (runBlock?.[1] === "Decide") {
		// Independent Check prerequisites and missed deadlines (hand-in.ts).
		if (/no verdict by its deadline/i.test(question))
			return {
				id: row.id,
				route: "no_request",
				answerer: "dispatcher",
				ownerClass: null,
				reason: "missed Check deadline keeps the existing dispatch wait",
			};
		return {
			id: row.id,
			route: "answerer",
			answerer: "verification_delegate",
			ownerClass: null,
			reason: "Check prerequisite goes to the verification delegate",
		};
	}
	const ownerClass = ownerOnlyAskClass({ subject: question, metadata });
	if (ownerClass)
		return {
			id: row.id,
			route: "owner",
			answerer: "owner",
			ownerClass,
			reason: `owner-only class: ${ownerClass}`,
		};
	if (runBlock)
		return {
			id: row.id,
			route: "answerer",
			answerer: "verification_delegate",
			ownerClass: null,
			reason:
				isRoutineWorkQuestion({ subject: question, prompt: "" }) ||
				isEvidenceCheckQuestion(question)
					? "routine or evidence question on a run blocker"
					: "run-blocker question outside the owner-only classes",
		};
	// Asks a person or a system notice created are not gated.
	if (row.creator !== "e" && row.creator !== "t")
		return {
			id: row.id,
			route: "owner",
			answerer: "owner_unchanged",
			ownerClass: null,
			reason:
				row.creator === "u"
					? "created under a person's identity; the gate routes agent asks only"
					: "system notice outside the Work question gate",
		};
	if (
		!["q", "i"].includes(row.kind) ||
		needsHumanWorkAttention({ subject: question, prompt: "", metadata })
	)
		return {
			id: row.id,
			route: "owner",
			answerer: "owner_unchanged",
			ownerClass: null,
			reason: !["q", "i"].includes(row.kind)
				? "handoff or coordination request is not gated"
				: "reserved by the human-attention check",
		};
	return {
		id: row.id,
		route: "answerer",
		answerer: "verification_delegate",
		ownerClass: null,
		reason: isEvidenceCheckQuestion(question)
			? "evidence check ('has X been sent?')"
			: "agent question outside the owner-only classes",
	};
}

export function replay(rows: ReplayRow[]) {
	const seen = new Map<string, string>();
	const routes: ReplayRoute[] = rows.map((row) => {
		const key = `${row.workItemId ?? "-"}|${row.text.toLowerCase().replace(/\W+/g, " ").trim()}`;
		const duplicateOf = row.workItemId ? (seen.get(key) ?? null) : null;
		if (!duplicateOf) seen.set(key, row.id);
		return { ...routeRow(row), duplicateOf };
	});
	const away = routes.filter((route) => route.route !== "owner");
	// A Check prerequisite that mentions an approval waits on that approval; it
	// is not itself an approval ask, so it is reported apart.
	const mentionsApproval = (row: ReplayRow) =>
		row.decision.startsWith("A") ||
		row.decision.replace(/^A/, "") === "approval" ||
		ownerOnlyAskClass({
			subject: row.text.replace(/^(Answer|Decide)\| /, ""),
		}) === "approval";
	const approvals = rows.filter(
		(row) => !row.text.startsWith("Decide| ") && mentionsApproval(row),
	);
	return {
		total: rows.length,
		routedAway: away.length,
		routedAwayShare: Number((away.length / rows.length).toFixed(3)),
		toOwner: routes.length - away.length,
		ownerByClass: Object.fromEntries(
			Object.entries(
				Object.groupBy(
					routes.filter((route) => route.route === "owner"),
					(route) => route.ownerClass ?? route.answerer,
				),
			).map(([key, list]) => [key, list?.length ?? 0]),
		),
		awayByAnswerer: Object.fromEntries(
			Object.entries(Object.groupBy(away, (route) => route.answerer)).map(
				([key, list]) => [key, list?.length ?? 0],
			),
		),
		approvalRows: approvals.length,
		approvalRowsRoutedAway: approvals.filter(
			(row) => routes.find((route) => route.id === row.id)?.route !== "owner",
		).length,
		checkPrerequisitesMentioningApproval: rows
			.filter((row) => row.text.startsWith("Decide| ") && mentionsApproval(row))
			.map((row) => row.id),
		// The gate only chooses a recipient; it has no path that answers.
		autoAnswered: 0,
		duplicates: routes.filter((route) => route.duplicateOf).length,
		routes,
	};
}

if (import.meta.main) {
	const file = process.argv[2];
	if (!file) {
		console.error(
			"Usage: bun scripts/eval/owner-question-gate-replay.ts <export.tsv>",
		);
		process.exit(2);
	}
	console.log(
		JSON.stringify(replay(parseExport(readFileSync(file, "utf8"))), null, 2),
	);
}
