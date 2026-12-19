import { countMap, day, type SessionSummary } from "./learn-profile-digest";
import type { Workstream } from "./learn-profile-workstream-types";

const DEADLINE =
	/\b(?:deadline|due|overdue|by (?:mon|tue|wed|thu|fri|sat|sun|today|tomorrow|end of|\d)|before (?:the )?(?:talk|demo|launch|meeting|\d)|today|tomorrow|this week|\d{1,2} (?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*)\b/i;

const REVENUE =
	/\b(?:billing|pricing|price|revenue|paid|payments?|invoices?|wallet|sales|deal|contract|pilot|procurement|subscription|credits?|customers?|leads?|onboarding)\b/i;

const BLOCKING =
	/\b(?:blocked|blocks|blocking|waiting|awaits|awaiting|stuck|outage|down for|everyone|all users|needs (?:his|her|their) (?:approval|reply)|pending (?:reply|approval))\b/i;

/** How a profile describes an organisation the person works for or with. */
export const CUSTOMER =
	/\b(?:customer|client|pilot|tenant|prospect|partner|buyer|investor|accelerator)\b/i;

/** Work that only tidies up: it belongs in open loops, never in the top three. */
export const HOUSEKEEPING =
	/^(?:verify|confirm|check|commit|push|run|re-?run|rebase|restart|update|clean|remove|delete|cancel|close|complete (?:the )?work|file (?:a )?work|settle|review (?:and|then) (?:commit|push|decide)|review the .*(?:patch|diff|changes)|re-?test|re-?verify|test|monitor|investigate why)\b/i;

export interface Priority {
	workstream: Workstream;
	score: number;
	signals: string[];
	customers: string[];
	daysAgo: number;
}

/**
 * Rank open workstreams by importance and recency: a customer, a deadline,
 * revenue or someone blocked raises the stakes; weight is days worked and
 * outcomes; recency decays over about a week.
 */
export function priorities(
	workstreams: Workstream[],
	summaries: Map<string, SessionSummary>,
	today: string,
	/** Organisations the profile names as customers, clients or partners. */
	known?: string[],
): Priority[] {
	const open = workstreams.filter((w) => w.status !== "done");
	// The organisation most workstreams mention is the person's own, not a customer.
	const mentions = countMap(
		workstreams.flatMap((w) => [
			...new Set(w.sessions.flatMap((f) => summaries.get(f.key)?.orgs ?? [])),
		]),
	);
	const ownOrgs = new Set(
		mentions
			.filter(([, n]) => n / (workstreams.length || 1) >= 0.4)
			.map(([o]) => o.toLowerCase()),
	);
	const maxWeight = Math.max(1, ...open.map((w) => w.weight));
	return open
		.map((w) => {
			const text = [
				w.state,
				w.next,
				...w.openLoops,
				...w.sessions
					.slice(0, 10)
					.flatMap((f) => summaries.get(f.key)?.openLoops ?? []),
			].join(" ");
			const customers = countMap(
				w.sessions.flatMap((f) => summaries.get(f.key)?.orgs ?? []),
			)
				.map(([o]) => o)
				.filter(
					(o) =>
						!ownOrgs.has(o.toLowerCase()) &&
						(!known || known.some((k) => k.toLowerCase() === o.toLowerCase())),
				)
				.slice(0, 3);
			const signals = [
				...(customers.length ? [`customer: ${customers.join(", ")}`] : []),
				...(DEADLINE.test(text) ? ["deadline"] : []),
				...(REVENUE.test(text) ? ["revenue"] : []),
				...(BLOCKING.test(text) ? ["blocking others"] : []),
			];
			const daysAgo = Math.max(
				0,
				Math.round((Date.parse(today) - Date.parse(day(w.to))) / 86_400_000),
			);
			const score =
				(0.5 + w.weight / maxWeight) *
				(1 + 0.5 * signals.length) *
				(1 / (1 + daysAgo / 7));
			return { workstream: w, score, signals, customers, daysAgo };
		})
		.sort((a, b) => b.score - a.score);
}
