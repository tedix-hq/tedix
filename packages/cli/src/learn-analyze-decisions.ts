import type { RunModel } from "./learn-analyze-models";
import {
	type Ask,
	clusterBy,
	day,
	type Ranked,
	tokens,
} from "./learn-analyze-rank";
import { short } from "./learn-analyze-signals";
import { humanReply } from "./learn-sessions";

const DECISION_CUE =
	/\b(?:let'?s (?:go with|use|keep|stick|switch|drop|move|stay)|we(?:'ll| will| should| go)? (?:go with|use|keep|stick with|switch to|drop|stay with)|go with|decided|decision|instead of|rather than|prefer|stick with|from now on|always|never|don'?t use|stop using|no more)\b/i;
const MAX_CANDIDATES = 400;
const CHUNK = 40;

export interface DecisionCandidate {
	text: string;
	session: string;
	at: string;
}

export function decisionCandidates(asks: Ask[]): DecisionCandidate[] {
	const seen = new Set<string>();
	const out: DecisionCandidate[] = [];
	for (const ask of asks) {
		if (ask.text.length > 1500 || !humanReply(ask.text)) continue;
		if (!DECISION_CUE.test(ask.text)) continue;
		const text = short(ask.text, 600);
		if (seen.has(text)) continue;
		seen.add(text);
		out.push({ text, session: ask.session, at: ask.at });
	}
	return out.sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, MAX_CANDIDATES);
}

export const DECISION_PROMPT = `Below are numbered messages one person typed to a coding agent.
Find only durable decisions the person made about how the product or the work is done:
a choice of X (often over an alternative), ideally with the reason. Skip one-off task
instructions, questions, status checks and complaints that choose nothing.
Return ONLY a JSON array, no prose: [{"i": <message number>, "decision": "<at most 14 words, e.g. Use D1 batch instead of transactions>", "because": "<at most 14 words, or empty>"}].
Paraphrase. Never include people's names, email addresses, secrets, tokens, URLs or customer data.
Return [] if none qualify.

`;

/** Ask the model for decisions in each chunk; malformed answers are dropped. */
export async function extractDecisions(
	candidates: DecisionCandidate[],
	runModel: RunModel,
	concurrency = 4,
): Promise<Array<DecisionCandidate & { decision: string; because: string }>> {
	const chunks: DecisionCandidate[][] = [];
	for (let i = 0; i < candidates.length; i += CHUNK)
		chunks.push(candidates.slice(i, i + CHUNK));
	const out: Array<DecisionCandidate & { decision: string; because: string }> =
		[];
	let next = 0;
	const worker = async () => {
		while (next < chunks.length) {
			const chunk = chunks[next++]!;
			const prompt =
				DECISION_PROMPT +
				chunk
					.map((c, i) => `${i + 1}. ${c.text.replace(/\n+/g, " ")}`)
					.join("\n");
			let raw: string;
			try {
				raw = await runModel(prompt);
			} catch {
				continue;
			}
			const json = raw.slice(raw.indexOf("["), raw.lastIndexOf("]") + 1);
			let parsed: unknown;
			try {
				parsed = JSON.parse(json);
			} catch {
				continue;
			}
			if (!Array.isArray(parsed)) continue;
			const usedIndexes = new Set<number>();
			for (const entry of parsed) {
				const index = entry?.i;
				if (!Number.isInteger(index) || usedIndexes.has(index)) continue;
				const source = chunk[index - 1];
				if (!source || typeof entry.decision !== "string") continue;
				const decision = short(entry.decision, 140);
				if (decision.length < 6) continue;
				usedIndexes.add(index);
				out.push({
					...source,
					decision,
					because:
						typeof entry.because === "string" ? short(entry.because, 140) : "",
				});
			}
		}
	};
	await Promise.all(Array.from({ length: concurrency }, worker));
	return out;
}

const cite = (d: { session: string; at: string }) =>
	`session ${d.session.slice(0, 8)}, ${d.at.slice(0, 16).replace("T", " ")} UTC`;

export function decisionLog(
	decisions: Array<DecisionCandidate & { decision: string; because: string }>,
	top = 10,
): Ranked[] {
	return clusterBy(decisions, (d) => tokens(d.decision), 0.5)
		.map((cluster) => {
			const items = [...cluster.items].sort((a, b) => (a.at < b.at ? -1 : 1));
			const newest = items[items.length - 1]!;
			const because = items.find((d) => d.because)?.because;
			return {
				label: because
					? `${newest.decision}, because ${because}`
					: newest.decision,
				count: items.length,
				sessions: new Set(items.map((d) => d.session)).size,
				last: day(newest.at),
				note:
					items.length > 1
						? `first ${cite(items[0]!)}; latest ${cite(newest)}`
						: cite(newest),
			};
		})
		.sort((a, b) => b.count - a.count || (a.last < b.last ? 1 : -1))
		.slice(0, top);
}
