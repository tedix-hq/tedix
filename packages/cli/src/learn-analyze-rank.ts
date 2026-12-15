import { short, type ToolEvent } from "./learn-analyze-signals";

const STALL_MS = 5 * 60_000;

type SessionToolEvents = { sessionId: string; tools: ToolEvent[] };

export interface Ranked {
	label: string;
	count: number;
	sessions: number;
	last: string;
	/** Extra short evidence, e.g. a reason or a citation. */
	note?: string;
}

const STOP = new Set(
	"a an the to and or of for in on at is are be it this that these those please pls plz can could would will you we i me my our us now then just ok okay so do it's its with from what whats what's how hey also again all any".split(
		" ",
	),
);
const ACK =
	/^(?:y|n|yes|no|yep|nope|ok|okay|k|sure|go|go ahead|go on|continue|proceed|do it|thanks|thank you|ty|next|done|stop|wait|great|good|perfect|nice|cool|right|correct|agreed|confirm|confirmed|approved|lgtm|yes please|ok continue|keep going|carry on|(?:ok |yes |ok yes )?lets (?:do it|go))$/;

export function tokens(text: string): string[] {
	return text
		.toLowerCase()
		.replace(/https?:\/\/\S+/g, " ")
		.replace(/[^a-z0-9\s-]/g, " ")
		.split(/\s+/)
		.filter((word) => word && !STOP.has(word))
		.map((word) => (word.length > 3 ? word.replace(/s$/, "") : word));
}

function jaccard(a: Set<string>, b: Set<string>): number {
	let shared = 0;
	for (const word of a) if (b.has(word)) shared++;
	return shared / (a.size + b.size - shared || 1);
}

interface Cluster<T> {
	words: Set<string>;
	items: T[];
}

/** Greedy near-duplicate clustering over word sets, via a word index. */
export function clusterBy<T>(
	items: T[],
	wordsOf: (item: T) => string[],
	threshold: number,
): Array<Cluster<T>> {
	const clusters: Array<Cluster<T>> = [];
	const exact = new Map<string, Cluster<T>>();
	const index = new Map<string, Array<Cluster<T>>>();
	for (const item of items) {
		const list = [...new Set(wordsOf(item))].sort();
		if (!list.length) continue;
		const key = list.join(" ");
		let cluster = exact.get(key);
		if (!cluster) {
			const words = new Set(list);
			const candidates = new Set(list.flatMap((w) => index.get(w) ?? []));
			cluster = [...candidates].find(
				(c) => jaccard(c.words, words) >= threshold,
			);
			if (!cluster) {
				cluster = { words, items: [] };
				clusters.push(cluster);
				for (const word of list)
					index.set(word, [...(index.get(word) ?? []), cluster]);
			}
			exact.set(key, cluster);
		}
		cluster.items.push(item);
	}
	return clusters;
}

const latest = (values: string[]) => values.reduce((a, b) => (a > b ? a : b));
export const day = (iso: string) => iso.slice(0, 10);

export type Ask = { text: string; at: string; session: string };

/** Asks typed at least `minCount` times across at least `minSessions` sessions. */
export function repeatedRequests(
	asks: Ask[],
	options = { minCount: 5, minSessions: 3, top: 10 },
): Ranked[] {
	const short_ = asks.filter((ask) => {
		if (ask.text.length > 200) return false;
		const phrase = ask.text
			.toLowerCase()
			.replace(/[^a-z0-9\s]/g, "")
			.trim();
		return !ACK.test(phrase);
	});
	return clusterBy(short_, (ask) => tokens(ask.text), 0.5)
		.map((cluster) => {
			const phrasings = new Map<string, number>();
			for (const ask of cluster.items) {
				const phrase = short(ask.text, 90);
				phrasings.set(phrase, (phrasings.get(phrase) ?? 0) + 1);
			}
			const [label] = [...phrasings].sort((a, b) => b[1] - a[1])[0]!;
			return {
				label,
				count: cluster.items.length,
				sessions: new Set(cluster.items.map((ask) => ask.session)).size,
				last: day(latest(cluster.items.map((ask) => ask.at))),
			};
		})
		.filter(
			(r) => r.count >= options.minCount && r.sessions >= options.minSessions,
		)
		.sort((a, b) => b.count - a.count || b.sessions - a.sessions)
		.slice(0, options.top);
}

/** Deterministic friction counts across sessions. */
export function frictionHotspots(
	sessions: SessionToolEvents[],
	options = { minSessions: 2, top: 10, perKind: 4 },
): Ranked[] {
	const spots = new Map<
		string,
		{
			label: string;
			count: number;
			sessions: Set<string>;
			last: string;
			minutes: number[];
		}
	>();
	const add = (
		key: string,
		label: string,
		session: string,
		at: string,
		ms?: number,
	) => {
		const spot = spots.get(key) ?? {
			label,
			count: 0,
			sessions: new Set<string>(),
			last: "",
			minutes: [],
		};
		spot.count++;
		spot.sessions.add(session);
		if (at > spot.last) spot.last = at;
		if (ms !== undefined) spot.minutes.push(Math.round(ms / 60_000));
		spots.set(key, spot);
	};
	for (const { sessionId, tools } of sessions) {
		let runHead = "";
		let run = 0;
		for (const tool of tools) {
			if (tool.denied)
				add(
					`deny\n${tool.head}`,
					`Permission denied or blocked: ${tool.head} (${tool.error})`,
					sessionId,
					tool.at,
				);
			else if (tool.failed)
				add(
					`fail\n${tool.head}\n${tool.error}`,
					`Failing: ${tool.head} (${tool.error || "non-zero exit"})`,
					sessionId,
					tool.at,
				);
			if (tool.failed && tool.head === runHead) run++;
			else run = tool.failed ? 1 : 0;
			runHead = tool.failed ? tool.head : "";
			if (run === 3)
				add(
					`loop\n${tool.head}`,
					`Retry loop: ${tool.head} failed 3+ times in a row`,
					sessionId,
					tool.at,
				);
			if (tool.ms !== null && tool.ms >= STALL_MS)
				add(
					`stall\n${tool.head}`,
					`Long stall: ${tool.head} took over 5 minutes`,
					sessionId,
					tool.at,
					tool.ms,
				);
		}
	}
	const ranked = [...spots.entries()]
		.filter(
			([key, s]) =>
				s.sessions.size >= options.minSessions &&
				s.count >= (key.startsWith("fail") ? 3 : 2),
		)
		.map(([key, s]) => {
			const minutes = s.minutes.sort((a, b) => a - b);
			return {
				kind: key.slice(0, key.indexOf("\n")),
				label: s.label,
				count: s.count,
				sessions: s.sessions.size,
				last: day(s.last),
				...(minutes.length
					? { note: `median ${minutes[Math.floor(minutes.length / 2)]} min` }
					: {}),
			};
		})
		.sort((a, b) => b.sessions - a.sessions || b.count - a.count);
	// Keep every kind visible: at most a few of one kind unless others run out.
	const picked = new Set<(typeof ranked)[number]>();
	const perKind = new Map<string, number>();
	for (const spot of ranked) {
		if (picked.size >= options.top) break;
		const used = perKind.get(spot.kind) ?? 0;
		if (used >= options.perKind) continue;
		perKind.set(spot.kind, used + 1);
		picked.add(spot);
	}
	for (const spot of ranked) if (picked.size < options.top) picked.add(spot);
	return ranked
		.filter((spot) => picked.has(spot))
		.map(({ kind: _kind, ...spot }) => spot);
}

export function rankAll(
	analysis: { asks: Ask[]; tools: SessionToolEvents[] },
	decisions: Ranked[] | null,
) {
	return {
		requests: repeatedRequests(analysis.asks),
		friction: frictionHotspots(analysis.tools),
		...(decisions ? { decisions } : {}),
	};
}
