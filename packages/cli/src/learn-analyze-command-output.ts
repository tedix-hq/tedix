import { basename } from "node:path";
import { redact } from "./hooks/decision-capture-redact";
import { scrub } from "./learn-sessions";

export const short = (text: string, limit: number) =>
	redact(scrub(text).replace(/\s+/g, " "), limit)[0];

/** Flags whose next word is their value, not a subcommand. */
const VALUE_FLAGS = new Set([
	"-w",
	"-C",
	"-R",
	"-c",
	"-o",
	"--cwd",
	"--organization",
	"--workspace",
	"--filter",
	"--repo",
	"--prefix",
]);

/** The first three meaningful words of a shell command, e.g. "git push origin". */
export function commandHead(command: string): string {
	const segments = command
		.split(/&&|\|\||;|\n|\|/)
		.map((segment) => segment.trim())
		.filter(Boolean);
	const segment =
		segments.find(
			(s) =>
				!/^(?:cd|export|set|source|sleep|echo|printf|true|:)\b/.test(s) &&
				// Not only assignments. Word by word: a single regex over the
				// whole segment backtracks exponentially on "0=0=0=...".
				!s.split(/\s+/).every((word) => /^\w+=/.test(word)),
		) ??
		segments[0] ??
		"";
	const out: string[] = [];
	const words = segment.split(/\s+/);
	for (let i = 0; i < words.length && out.length < 3; i++) {
		const word = words[i]!;
		if (!out.length && /^\w+=/.test(word)) continue;
		if (word.startsWith("-")) {
			if (VALUE_FLAGS.has(word)) i++;
			continue;
		}
		if (/^["'$`(<>{\\]/.test(word)) break;
		if (word.includes("://")) {
			out.push(word.replace(/^\w+:\/\/([^/\s]+).*$/, "$1"));
			continue;
		}
		out.push(word.includes("/") ? basename(word) || word : word);
	}
	return short(out.join(" "), 60) || "shell";
}

const BOILERPLATE =
	/^(?:Exit code:? -?\d+|Script (?:failed|completed)|Wall time|Output:|Script error:|Chunk ID|Original token count|Process exited|Command:|Warning: truncated output|Total output lines)/i;
const ERRORISH =
	/error|fail|denied|not found|no such|refus|cannot|can't|unable|invalid|fatal|reject|blocked|timed? ?out|permission/i;

/** One stable, redacted line that names what went wrong. */
export function errorLine(output: string): string {
	const lines = output
		.replace(/<\/?tool_use_error>/g, "")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line && !BOILERPLATE.test(line));
	const line = lines.find((l) => ERRORISH.test(l)) ?? lines[0] ?? "";
	// Bound redaction work while leaving room beyond the displayed summary.
	return short(
		scrub(line.slice(0, 1000))
			.replace(/https?:\/\/([^/\s]+)\S*/g, "$1")
			.replace(/(?:~|\.{1,2}|[\w.@-]+)?(?:\/[^\s'"`:,)/]+)+\/?/g, "<path>")
			.replace(/\b[0-9a-f]{7,}\b/gi, "<id>")
			.replace(/\d+/g, "N"),
		90,
	);
}

/** Exit 1 from a search or comparison means "no match", not an error. */
const NO_MATCH = /^(?:rg|grep|egrep|fgrep|test|diff|cmp|\[)\b/;

/** A pipeline exits with its last stage: `ls | grep x` finding nothing is no error. */
export function searchCommand(command: string): boolean {
	const last = command
		.split(/&&|\|\||;|\n|\|/)
		.map((stage) => stage.trim().replace(/^(?:\w+=\S*\s+)+/, ""))
		.filter(Boolean)
		.at(-1);
	return NO_MATCH.test(commandHead(command)) || NO_MATCH.test(last ?? "");
}
