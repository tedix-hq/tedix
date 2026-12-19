export type AttributionTier = "session" | "coauthor";

export interface CommitAttribution {
	sessions: Map<string, string>;
	coAuthors: Map<string, string>;
	authors: Map<string, string>;
}

interface Actor {
	id: string;
	label: string;
	tier: AttributionTier;
}

const AGENT_SESSION = /^Agent-Session:[ \t]*(\S+)/m;
const WORK_ITEM = /^Work-Item:[ \t]*(\S+)/m;
const AI_COAUTHOR = /^Co-[Aa]uthored-[Bb]y:[ \t]*([^<\n]*?)\s*</m;
const AI_NAME =
	/(claude|codex|cursor|copilot|gemini|opencode|devin|openai|anthropic)/i;

export function readCommitTrailers(body: string) {
	const coAuthor = AI_COAUTHOR.exec(body)?.[1]?.trim();
	return {
		session: AGENT_SESSION.exec(body)?.[1],
		item: WORK_ITEM.exec(body)?.[1],
		coAuthor: coAuthor && AI_NAME.test(coAuthor) ? coAuthor : undefined,
	};
}

/**
 * Prefer the exact Agent-Session trailer. Fall back to the AI co-author and
 * commit author, so different people using the same harness stay distinct.
 */
export function actorOf(
	sha: string,
	{ sessions, coAuthors, authors }: CommitAttribution,
): Actor | null {
	const session = sessions.get(sha);
	if (session) return { id: session, label: session, tier: "session" };
	const co = coAuthors.get(sha);
	if (!co) return null;
	const harness = AI_NAME.exec(co)?.[1]?.toLowerCase() ?? "agent";
	const who = authors.get(sha) ?? "";
	const id = `${harness}|${who}`;
	return { id, label: who ? `${harness} · ${who}` : harness, tier: "coauthor" };
}
