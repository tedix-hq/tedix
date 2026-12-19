import type { RunModel } from "./learn-analyze-models";
import { one } from "./learn-profile-digest";
import type { PersonProfile } from "./learn-profile-insights";
import { type Json, parseJson } from "./learn-profile-model";
import { HOUSEKEEPING, type Priority } from "./learn-profile-priorities";

const PLAN_PROMPT = `You are an assistant that has just read one person's whole agent history and now meets them for the first time. Below: the goals they set their agents, notes their agents keep, and their open workstreams ranked by stakes (customer, deadline, revenue, blocking others) and recency, with where each stands.
Only state names, numbers and versions that appear in the input below.
Return ONLY one JSON object, no prose:
{"actions":[{"title":"<starts with a verb, at most 12 words>","why":"<one sentence: which goal or stake it serves, citing the evidence>","workstream":"<workstream name>","kind":"delegate|factory|doc","start":"<what Tedix does first, at most 20 words>","tedi":"<for delegate: the slug of the best-fit tedi from the list, else empty>"}]}
Give 5 actions, best first. Each is one concrete, valuable step Tedix can start today on its own: "delegate" hands a piece of real work to an AI teammate (a tedi), "factory" sets up a recurring scheduled run that produces something, "doc" drafts a document they need (a plan, a proposal, a customer brief). Call an organisation a customer only when the ranked list marks it "customer". Pick from their stated goals and the highest-stakes open work: moving a customer, a deadline, revenue or unblocking others beats internal polish. Never housekeeping: no verifying, confirming, committing, pushing, re-running tests or tidying the board. Never invent facts.

`;

interface Plan {
	actions: PersonProfile["actions"];
}

export async function planNow(input: {
	ranked: Priority[];
	/** Titles of earlier profile proposals still open in the inbox. */
	pending?: string[];
	/** The organization's tedis a delegated action can name. */
	team?: Array<{ slug: string; name: string }>;
	/** True for an action the member already answered in their inbox. */
	answered?: (title: string) => boolean;
	goals: string[];
	notes: string[];
	run: RunModel;
	today: string;
}): Promise<Plan> {
	const sections = [
		`TODAY: ${input.today}`,
		"GOALS THEY SET THEIR AGENTS (newest first):",
		...input.goals.slice(0, 25).map((g) => `- ${g.slice(0, 240)}`),
		"",
		"NOTES THEIR AGENTS KEEP ABOUT PRIORITIES:",
		...input.notes
			.filter((n) =>
				/\b(?:goal|strateg|priorit|customer|revenue|launch|pilot|deadline|investor|pitch|sales|lead)/i.test(
					n,
				),
			)
			.slice(0, 40)
			.map((n) => `- ${n.slice(0, 220)}`),
		"",
		...(input.pending?.length
			? [
					"ALREADY IN THEIR INBOX FROM AN EARLIER RUN (keep one, with its exact title, while it is still among the best; drop it when newer work matters more):",
					...input.pending.slice(0, 6).map((t) => `- ${t.slice(0, 200)}`),
					"",
				]
			: []),
		...(input.team?.length
			? [
					"TEDIS (AI TEAMMATES) WHO CAN TAKE DELEGATED WORK, slug: name:",
					...input.team.slice(0, 30).map((t) => `- ${t.slug}: ${t.name}`),
					"",
				]
			: []),
		"OPEN WORKSTREAMS, HIGHEST STAKES FIRST:",
		...input.ranked.slice(0, 8).map(({ workstream: w, signals, daysAgo }) =>
			[
				`- ${w.name} (${w.days} days worked, ${w.shipped} sessions shipped, last ${daysAgo === 0 ? "today" : `${daysAgo} days ago`}${signals.length ? `; ${signals.join("; ")}` : ""}${w.project ? `; project ${w.project.key}` : ""}): ${w.state || w.description}`,
				...w.parts
					.slice(0, 4)
					.filter((p) => p.line)
					.map((p) => `  - ${p.name}: ${p.line}`),
				...(w.next ? [`  Next: ${w.next}`] : []),
				...(w.openLoops.length ? [`  Open: ${w.openLoops.join("; ")}`] : []),
			].join("\n"),
		),
	];
	let parsed: Json | null = null;
	for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
		try {
			parsed = parseJson(
				await input.run(PLAN_PROMPT + sections.join("\n")),
				"{",
			);
		} catch {
			parsed = null;
		}
	}
	const proposed: PersonProfile["actions"] = Array.isArray(parsed?.actions)
		? parsed.actions
				.filter((a: Json) => a && typeof a.title === "string")
				.map((a: Json) => ({
					title: one(a.title, 140),
					why: one(String(a.why ?? ""), 300),
					workstream: one(String(a.workstream ?? ""), 60),
					kind: ["delegate", "factory", "doc"].includes(a.kind)
						? a.kind
						: "delegate",
					start: one(String(a.start ?? ""), 200),
					...(a.kind === "delegate" &&
					input.team?.some((t) => t.slug === a.tedi)
						? { tedi: String(a.tedi) }
						: {}),
				}))
		: [];
	// Strategic only; different workstreams first, so the three cover different work.
	const strategic = proposed.filter(
		(a) => a.title && !HOUSEKEEPING.test(a.title) && !input.answered?.(a.title),
	);
	const actions: PersonProfile["actions"] = [];
	for (const a of strategic)
		if (
			actions.length < 3 &&
			!actions.some(
				(b) => b.workstream.toLowerCase() === a.workstream.toLowerCase(),
			)
		)
			actions.push(a);
	for (const a of strategic)
		if (actions.length < 3 && !actions.includes(a)) actions.push(a);
	// Too few strategic actions: a plan for the highest-stakes workstreams.
	for (const { workstream: w, signals } of input.ranked) {
		if (actions.length >= 3) break;
		if (
			actions.some((a) => a.workstream.toLowerCase() === w.name.toLowerCase())
		)
			continue;
		actions.push({
			title: `Draft a one-page plan to move ${w.name} forward`,
			why: `${w.name} was worked on ${w.days} days${signals.length ? ` (${signals.join("; ")})` : ""} and still has open work.`,
			workstream: w.name,
			kind: "doc",
			start:
				"Collect its open loops and Work Items into a short plan with owners and dates.",
		});
	}
	return { actions };
}
