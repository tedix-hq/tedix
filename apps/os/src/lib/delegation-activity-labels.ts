import { sentenceCase } from "@/lib/format";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

export function cleanActivityText(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const clean = sanitizeUntrustedText(value).replace(/\s+/g, " ").trim();
	return clean || null;
}

type ToolVerb = { past: string; now: string };

/** First word of a tool id → how to say it, done and in progress. */
const TOOL_VERBS: Record<string, ToolVerb> = {
	search: { past: "Searched", now: "Searching" },
	find: { past: "Searched", now: "Searching" },
	query: { past: "Searched", now: "Searching" },
	lookup: { past: "Looked up", now: "Looking up" },
	read: { past: "Read", now: "Reading" },
	get: { past: "Read", now: "Reading" },
	fetch: { past: "Read", now: "Reading" },
	scrape: { past: "Read", now: "Reading" },
	markdown: { past: "Read", now: "Reading" },
	view: { past: "Read", now: "Reading" },
	load: { past: "Loaded", now: "Loading" },
	list: { past: "Listed", now: "Listing" },
	open: { past: "Opened", now: "Opening" },
	create: { past: "Created", now: "Creating" },
	add: { past: "Added", now: "Adding" },
	update: { past: "Updated", now: "Updating" },
	edit: { past: "Edited", now: "Editing" },
	set: { past: "Updated", now: "Updating" },
	rename: { past: "Renamed", now: "Renaming" },
	move: { past: "Moved", now: "Moving" },
	delete: { past: "Deleted", now: "Deleting" },
	remove: { past: "Removed", now: "Removing" },
	archive: { past: "Archived", now: "Archiving" },
	send: { past: "Sent", now: "Sending" },
	reply: { past: "Replied to", now: "Replying to" },
	post: { past: "Posted", now: "Posting" },
	publish: { past: "Published", now: "Publishing" },
	comment: { past: "Commented on", now: "Commenting on" },
	write: { past: "Wrote", now: "Writing" },
	draft: { past: "Drafted", now: "Drafting" },
	save: { past: "Saved", now: "Saving" },
	run: { past: "Ran", now: "Running" },
	exec: { past: "Ran", now: "Running" },
	execute: { past: "Ran", now: "Running" },
	start: { past: "Started", now: "Starting" },
	launch: { past: "Started", now: "Starting" },
	stop: { past: "Stopped", now: "Stopping" },
	close: { past: "Closed", now: "Closing" },
	clone: { past: "Cloned", now: "Cloning" },
	checkout: { past: "Checked out", now: "Checking out" },
	upload: { past: "Uploaded", now: "Uploading" },
	download: { past: "Downloaded", now: "Downloading" },
	check: { past: "Checked", now: "Checking" },
	verify: { past: "Checked", now: "Checking" },
	test: { past: "Tested", now: "Testing" },
	validate: { past: "Checked", now: "Checking" },
	ask: { past: "Asked", now: "Asking" },
	call: { past: "Called", now: "Calling" },
	generate: { past: "Generated", now: "Generating" },
	summarize: { past: "Summarized", now: "Summarizing" },
	analyze: { past: "Analyzed", now: "Analyzing" },
	compare: { past: "Compared", now: "Comparing" },
};

const WEB_TOOLS =
	/\b(browser|firecrawl|web|http|crawl|scrape|markdown|url|page|site)\b/;
const COMPUTER_TOOLS =
	/\b(computer|workstation|sandbox|terminal|shell|bash|exec|command|container)\b/;

const toolWords = (value: string): string[] =>
	value
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.toLowerCase()
		.split(/[._:/\s-]+/)
		.filter(Boolean);

/**
 * "reddit__search_posts" → "Searched Reddit posts" / "Searching Reddit posts";
 * tool families a person recognises (web, computer) get fixed wording. The
 * raw id stays a hover title.
 */
export function describeTool(name: string): ToolVerb {
	const safe = sanitizeUntrustedText(name).trim();
	if (!safe) return { past: "Tool action", now: "Working" };
	const [app, tool] = safe.includes("__")
		? safe.split("__", 2)
		: [null, safe.replace(/^functions\./, "")];
	const words = toolWords(tool ?? "");
	const appName = app ? sentenceCase(toolWords(app).join(" ")) : null;
	const haystack = ` ${[...toolWords(app ?? ""), ...words].join(" ")} `;
	const verb = words.length ? TOOL_VERBS[words[0]!] : undefined;
	const rest = words.slice(verb ? 1 : 0).join(" ");
	if (WEB_TOOLS.test(haystack)) {
		return words.some((word) => TOOL_VERBS[word]?.past === "Searched")
			? { past: "Searched the web", now: "Searching the web" }
			: { past: "Read a web page", now: "Reading a web page" };
	}
	// Tedix code mode runs a short script over several Tedix tools; its raw id
	// ("tedix_mcp__code") reads as "Tedix mcp code".
	if (/ (tedix|mcp) /.test(haystack) && words[words.length - 1] === "code") {
		return { past: "Used Tedix tools", now: "Using Tedix tools" };
	}
	if (COMPUTER_TOOLS.test(haystack)) {
		if (verb && ["Ran", "Called"].includes(verb.past))
			return { past: "Ran a command", now: "Running a command" };
		if (verb && ["Started", "Opened", "Created"].includes(verb.past))
			return { past: "Started a computer", now: "Starting a computer" };
		if (verb?.past === "Stopped")
			return { past: "Stopped the computer", now: "Stopping the computer" };
		return { past: "Used the computer", now: "Using the computer" };
	}
	if (verb) {
		const object = [appName, rest].filter(Boolean).join(" ");
		return {
			past: object ? `${verb.past} ${object}` : verb.past,
			now: object ? `${verb.now} ${object}` : verb.now,
		};
	}
	const plain = appName
		? `${appName}: ${words.join(" ") || "action"}`
		: sentenceCase(words.join(" "));
	return { past: plain, now: plain };
}

const RUNTIME_LABELS: Record<string, string> = {
	thinking: "Getting ready",
	"wrapping up": "Wrapping up",
	delegating: "Asking a helper",
};

/**
 * The runtime's progress label as a sentence: "calling <tool_id>" names the
 * tool in plain words, known runtime labels are mapped, anything else is
 * sentence-cased without its trailing ellipsis.
 */
export function plainRuntimeLabel(
	label: string | null | undefined,
): string | null {
	const clean = cleanActivityText(label)
		?.replace(/(?:…|\.{3})+$/, "")
		.trim();
	if (!clean) return null;
	const call = clean.match(/^calling ([\w.:/-]+)$/i);
	if (call) return describeTool(call[1]!).now;
	return (
		RUNTIME_LABELS[clean.toLowerCase()] ??
		clean[0]!.toUpperCase() + clean.slice(1)
	);
}

const TECHNICAL_TEXT =
	/[{}[\]<>]|https?:\/\/|\b[A-Z][A-Za-z]+(Error|Exception)\b|\b(status|code)\b[^.]*\b\d{3}\b|\bat [\w$.]+ \(|\bE[A-Z]{4,}\b|\bundefined\b|\b[a-z]+_[a-z_]+\b/;

/**
 * A failed run's reason in plain words. Known reason codes get a sentence;
 * a readable runtime message is kept, a technical one is replaced. The raw
 * text stays available for a hover title.
 */
export function plainFailure(input: {
	reason?: string | null;
	error?: string | null;
	/** The tedi's display name, when the caller knows it. */
	who?: string | null;
}): string {
	const who = cleanActivityText(input.who) ?? "That assistant";
	if (input.reason === "runtime_unavailable")
		return `${who} isn't available right now.`;
	if (input.reason === "dispatch_failed")
		return `The task couldn't be handed to ${who}.`;
	const error = cleanActivityText(input.error);
	if (!error || TECHNICAL_TEXT.test(error))
		return "Something went wrong before it finished.";
	const sentence =
		error.length > 160 ? `${error.slice(0, 159).trimEnd()}…` : error;
	return /[.!?…]$/.test(sentence)
		? sentence[0]!.toUpperCase() + sentence.slice(1)
		: `${sentence[0]!.toUpperCase()}${sentence.slice(1)}.`;
}
