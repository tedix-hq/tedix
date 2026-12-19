import type { RunModel } from "./learn-analyze-models";
import { repeatedRequests } from "./learn-analyze-rank";
import type { SessionFacts } from "./learn-facts";
import {
	countMap,
	day,
	one,
	strings,
	type SessionSummary,
} from "./learn-profile-digest";
import { type Json, parseJson } from "./learn-profile-model";
import { usageStats } from "./learn-profile-stats";
import type { Workstream } from "./learn-profile-workstream-types";

export interface PersonProfile {
	role: string;
	focus: string[];
	style: string[];
	workflows: Array<{
		name: string;
		evidence: string;
		kind: string;
		proposal: string;
	}>;
	people: Array<{ name: string; context: string }>;
	orgs: Array<{ name: string; context: string }>;
	tools: string[];
	/** Recorded activity for the last seven UTC dates, with session sources. */
	week: string;
	actions: Array<{
		title: string;
		why: string;
		workstream: string;
		kind: "delegate" | "factory" | "doc";
		/** What Tedix does first. */
		start: string;
		/** For delegate: the slug of the tedi it names. */
		tedi?: string;
	}>;
}

const PROFILE_PROMPT = `You are writing down what an assistant has learned about one person from their own coding-agent history, so it can start helping them at once. Below: their workstreams with status, usage statistics, requests they repeat, failures they keep hitting, preference notes their agents keep, things they said about how they want work done, and the people and organisations their sessions mention.
Return ONLY one JSON object, no prose:
{"role":"<one sentence: what they do, inferred from the work>","focus":["<current focus areas, at most 6>"],"style":["<how they like to work: concrete preferences and habits, each with its evidence; at most 8>"],"workflows":[{"name":"<a workflow they repeat>","evidence":"<how often and where it shows>","kind":"skill|factory","proposal":"<what Tedix would run for them, at most 20 words>"}],"people":[{"name":"<name>","context":"<how they relate to the work, at most 12 words>"}],"orgs":[{"name":"<company, customer or partner>","context":"<at most 12 words>"}],"tools":["<tools and services they rely on>"]}
At most 6 workflows, only things they actually repeat; a "factory" is a recurring scheduled run, a "skill" a reusable procedure. Never invent facts.

`;

function toProfile(raw: Json | null): PersonProfile {
	const pairs = (value: unknown, limit: number) =>
		Array.isArray(value)
			? value
					.filter((v) => v && typeof v.name === "string")
					.slice(0, limit)
					.map((v) => ({
						name: one(v.name, 80),
						context: one(String(v.context ?? ""), 140),
					}))
			: [];
	return {
		role: one(String(raw?.role ?? ""), 300),
		focus: strings(raw?.focus, 6, 160),
		style: strings(raw?.style, 8, 240),
		workflows: Array.isArray(raw?.workflows)
			? raw.workflows.slice(0, 6).map((w: Json) => ({
					name: one(String(w?.name ?? ""), 100),
					evidence: one(String(w?.evidence ?? ""), 200),
					kind: w?.kind === "factory" ? "factory" : "skill",
					proposal: one(String(w?.proposal ?? ""), 200),
				}))
			: [],
		people: pairs(raw?.people, 25),
		orgs: pairs(raw?.orgs, 25),
		tools: strings(raw?.tools, 15, 80),
		week: "",
		actions: [],
	};
}

export async function buildProfile(input: {
	sessions: SessionFacts[];
	summaries: Map<string, SessionSummary>;
	workstreams: Workstream[];
	notes: string[];
	run: RunModel;
}): Promise<PersonProfile> {
	const stats = usageStats(input.sessions);
	const summaries = [...input.summaries.values()];
	const repeated = repeatedRequests(
		input.sessions.flatMap((f) =>
			f.asks.map((a) => ({ text: a.text, at: a.at, session: f.key })),
		),
		{ minCount: 3, minSessions: 2, top: 12 },
	);
	const sections = [
		"WORKSTREAMS (most days worked first):",
		...input.workstreams.map(
			(w) =>
				`- ${w.name} [${w.status}] ${w.days} days worked ${day(w.from)}..${day(w.to)}${w.project ? ` project ${w.project.key}` : ""}: ${w.state || w.description}${w.next ? ` Next: ${w.next}` : ""}${w.openLoops.length ? ` Open: ${w.openLoops.join("; ")}` : ""}`,
		),
		"",
		"USAGE:",
		JSON.stringify({ ...stats, hours: stats.hours.join(" ") }),
		"",
		"REPEATED REQUESTS:",
		...repeated.map(
			(r) =>
				`- "${r.label}" ${r.count}× in ${r.sessions} sessions, last ${r.last}`,
		),
		"",
		"PREFERENCE NOTES THEIR AGENTS KEEP:",
		...input.notes.slice(0, 120).map((n) => `- ${n.slice(0, 220)}`),
		"",
		"SAID ABOUT HOW THEY WANT WORK DONE:",
		...countMap(summaries.flatMap((s) => s.preferences))
			.slice(0, 60)
			.map(([p]) => `- ${p}`),
		"",
		"PEOPLE MENTIONED (count):",
		countMap(summaries.flatMap((s) => s.people))
			.slice(0, 40)
			.map(([n, c]) => `${n} ${c}`)
			.join(", "),
		"ORGANISATIONS MENTIONED (count):",
		countMap(summaries.flatMap((s) => s.orgs))
			.slice(0, 40)
			.map(([n, c]) => `${n} ${c}`)
			.join(", "),
	];
	let parsed: Json | null = null;
	for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
		try {
			parsed = parseJson(
				await input.run(PROFILE_PROMPT + sections.join("\n")),
				"{",
			);
		} catch {
			parsed = null;
		}
	}
	return toProfile(parsed);
}
