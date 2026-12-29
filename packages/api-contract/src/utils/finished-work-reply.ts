/** The fenced block chat shows as a closed "Details" section. */
export const CHAT_DETAILS_LANGUAGE = "details";

/** What people call each place a change is served from. */
export const SURFACE_NAME: Record<string, string> = {
	api: "the Tedix API",
	os: "Tedix OS",
	mcp: "the Tedix MCP server",
	tedi: "the tedi service",
	"tedi-runtime": "the tedi runtime",
};

/** How an agent reports finished Work in a chat. */
export const FINISHED_WORK_REPLY_GUIDANCE = [
	"When the result itself is what the person asked for, such as a plan, a list, an answer or a text, give it whole and keep its wording and line breaks. Do not describe or shorten it.",
	"When you report any other finished work, use one or two plain sentences first: what changed for the person, and what they can do now. If it failed, was stopped or is not verified, say that there and give the reason in plain words.",
	"Then link the Work Item with words, for example [Open task](/work/items/ID). When a Check judged it, also link [View evidence](/work/items/CHECK_ID). When an answer or approval is needed, link that question. Never show a bare path or ID as the link text, and never write a link you were not given.",
	`Put release IDs, commit SHAs, file paths, test names and command output only in one closed section at the end: a fenced code block whose language is \`${CHAT_DETAILS_LANGUAGE}\`, with a Markdown list inside and no other fence in it. Leave it out when there is nothing to put there.`,
].join(" ");
