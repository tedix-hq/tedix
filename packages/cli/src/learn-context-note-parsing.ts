import { type AgentSessionDecision } from "@tedix/api-contract/schemas/agent-session-decisions";
import { short } from "./learn-context-candidates";

/** The first sentence of a goal, which is its point. */
export function goalTitle(objective: string): string {
	const first = objective.split(/(?<=[.!?:;])\s|\n/)[0] ?? objective;
	return short(first, 140);
}

export interface MemoryNote {
	harness: AgentSessionDecision["harness"];
	path: string;
	text: string;
	at: string;
	/** A transcript directory whose sessions locate the note, if any. */
	sessionDirectory: string | null;
}

export function frontmatter(text: string): Record<string, string> {
	const match = /^---\n([\s\S]*?)\n---/.exec(text);
	const out: Record<string, string> = {};
	if (!match) return out;
	for (const line of match[1]!.split("\n")) {
		const field = /^\s*([\w-]+):\s*(.*)$/.exec(line);
		if (field)
			out[field[1]!] = field[2]!
				.replace(/^["']|["']$/g, "")
				.replace(/\\"/g, '"');
	}
	return out;
}

/** Bullets under a heading whose name says it is about the person. */
export function preferenceBullets(markdown: string): string[] {
	const out: string[] = [];
	let inSection = false;
	for (const line of markdown.split("\n")) {
		const heading = /^#{1,4}\s+(.*)$/.exec(line);
		if (heading) {
			inSection =
				/prefer|style|how (?:i|the user|we) work|about me|working/i.test(
					heading[1]!,
				);
			continue;
		}
		const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
		if (inSection && bullet) out.push(bullet[1]!);
	}
	return out;
}

export const MIN_NOTE_CHARS = 24;
export const NOTE_CHARS = 900;
