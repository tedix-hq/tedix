import { basename, relative } from "node:path";
import { redact } from "./hooks/decision-capture-redact";
import { commandHead, errorLine } from "./learn-analyze-signals";
import { bump, UUID_PATTERN, type SessionFacts } from "./learn-facts";
import { repositoryOf } from "./learn-repository";
import { humanText, scrub } from "./learn-sessions";
import type { TranscriptFile, TranscriptRow } from "./learn-transcripts";

const ASK_CHARS = 400;
const KEEP_ASKS = 30;
const WORK_ITEM = new RegExp(
	`(?:Work Items?|work[_ ]?item(?:Id|_id)?|work/items/|workItemId)["'\\s:=/]{0,4}(${UUID_PATTERN})`,
	"gi",
);
const OUTPUT = new RegExp(
	`(?:/outputs/|outputId["'\\s:=]{1,4})(${UUID_PATTERN})`,
	"gi",
);
const COMMIT = /^\[([^\]\s]+)(?: \(root-commit\))? ([0-9a-f]{7,40})\] (.+)$/gm;
/** `git commit -m "subject"`, `-m 'subject'` or a heredoc's first line. */
const COMMIT_MESSAGE =
	/\bgit commit\b[^\n]*?\s-m\s+(?:"\$\(cat <<-?'?EOF'?\n([^\n]+)|"((?:\\.|[^"\\\n])+)"|'([^'\n]+)')/;
const CALLABLE = /\b([a-z][a-z0-9]*)\.([a-z][a-z0-9]*_[a-z0-9_]+)\s*\(/g;
const ARTIFACT_URL = /https:\/\/claude\.ai\/(?:code\/)?artifact\/[\w-]+/g;
const FILE_MARKER = /\*\*\* (?:Update|Add) File: ([^\n]+)/g;
const URL = /https?:\/\/[^\s"'`)<>\]]+/g;
const NOT_CALLABLE = new Set([
	"tools",
	"tool",
	"subprocess",
	"base64",
	"shutil",
	"pathlib",
	"datetime",
	"time",
	"sys",
	"re",
	"np",
	"target",
	"clock",
	"codemode",
	"console",
	"json",
	"math",
	"object",
	"array",
	"promise",
	"string",
	"number",
	"date",
	"process",
	"path",
	"fs",
	"r",
	"x",
	"s",
	"self",
	"this",
]);

export const cleanFactText = (
	text: string,
	limit: number,
	keep: "head" | "tail" = "head",
) => redact(scrub(text).replace(/\s+/g, " ").trim(), limit, keep)[0];

function emptyFacts(file: TranscriptFile): SessionFacts {
	return {
		key: "",
		harness: file.harness,
		sessionId: "",
		kind: file.subagent ? "subagent" : "interactive",
		parent: null,
		cwd: null,
		repository: null,
		repoUrl: null,
		branch: null,
		title: null,
		brief: null,
		from: "",
		to: "",
		activeMinutes: 0,
		asks: [],
		askCount: 0,
		hours: [],
		lastAgent: "",
		tools: {},
		mcp: {},
		skills: {},
		commands: {},
		filesWritten: [],
		commits: [],
		pushes: 0,
		urls: [],
		searches: [],
		workItems: {},
		outputs: [],
		artifacts: [],
		cliWorkspaces: [],
		delegated: [],
		errors: [],
		errorCount: 0,
		toolCalls: 0,
		subagents: 0,
	};
}

/** Accumulates one session's facts row by row. */
export class FactCollector {
	facts: SessionFacts;
	private last = 0;
	private active = 0;
	private files = new Set<string>();
	private outputs = new Set<string>();
	private artifacts = new Set<string>();
	private urls = new Set<string>();
	private commits = new Map<string, string>();
	private workspaces = new Set<string>();
	private asks: Array<{ text: string; at: string }> = [];
	/** Subjects of commits whose output did not show (Codex hides most). */
	private subjects = new Set<string>();

	constructor(file: TranscriptFile) {
		this.facts = emptyFacts(file);
	}

	time(at: unknown) {
		if (typeof at !== "string") return;
		const ms = Date.parse(at);
		if (Number.isNaN(ms)) return;
		if (!this.facts.from || at < this.facts.from) this.facts.from = at;
		if (!this.facts.to || at > this.facts.to) this.facts.to = at;
		if (this.last && ms > this.last && ms - this.last < 15 * 60_000)
			this.active += ms - this.last;
		if (ms > this.last) this.last = ms;
	}

	ask(raw: string, at: unknown) {
		const text = humanText(raw);
		if (!text || typeof at !== "string") return;
		this.facts.askCount++;
		this.asks.push({ text: cleanFactText(text, ASK_CHARS), at });
		const hour = new Date(at).getHours();
		if (!Number.isNaN(hour)) this.facts.hours.push(hour);
		this.ids(text);
	}

	/** The first message of a sub-agent or work run: its assignment. */
	briefFrom(raw: string) {
		if (this.facts.brief) return;
		const text = raw.trim();
		if (text) {
			this.facts.brief = cleanFactText(text, 700);
			this.ids(text);
		}
	}

	agent(text: string) {
		const value = text.trim();
		if (value) this.facts.lastAgent = value;
	}

	ids(text: string) {
		for (const match of text.matchAll(WORK_ITEM))
			bump(this.facts.workItems, match[1]!.toLowerCase());
		for (const match of text.matchAll(OUTPUT))
			this.outputs.add(match[1]!.toLowerCase());
	}

	file(path: unknown) {
		if (typeof path !== "string" || !path) return;
		const base = this.facts.cwd;
		let shown = path.trim();
		if (base && shown.startsWith(base)) shown = relative(base, shown);
		const marker = shown.indexOf("/.claude/worktrees/");
		if (marker >= 0)
			shown = shown
				.slice(marker)
				.replace(/^\/\.claude\/worktrees\/[^/]+\//, "");
		this.files.add(scrub(shown));
	}

	url(raw: unknown) {
		if (typeof raw !== "string") return;
		const value = scrub(raw.replace(/[),.;]+$/, ""));
		if (/^https?:\/\//.test(value) && !/localhost|127\.0\.0\.1/.test(value))
			this.urls.add(value.slice(0, 200));
	}

	command(command: string) {
		bump(this.facts.commands, commandHead(command));
		if (/\b(?:git push|bun run push)\b/.test(command)) this.facts.pushes++;
		const message = COMMIT_MESSAGE.exec(command);
		const subject = message?.[1] ?? message?.[2] ?? message?.[3];
		if (subject) this.subjects.add(cleanFactText(subject, 140));
		for (const match of command.matchAll(
			/\btedix\b[^\n|;&]*?\s(?:-w|--workspace|--organization)\s+([\w.-]+)/g,
		))
			this.workspaces.add(match[1]!);
		if (/\btedix\b[^\n]*\bcode\b/.test(command)) this.callables(command);
		if (/\b(?:curl|wget|xh|http)\b/.test(command))
			for (const match of command.matchAll(URL)) this.url(match[0]);
		this.ids(command);
		for (const match of command.matchAll(FILE_MARKER)) this.file(match[1]);
	}

	callables(source: string) {
		for (const match of source.matchAll(CALLABLE)) {
			if (match[1]!.length < 3 || NOT_CALLABLE.has(match[1]!)) continue;
			bump(this.facts.mcp, `tedix:${match[1]}.${match[2]}`);
		}
	}

	output(raw: string, failed: boolean, head: string) {
		// Codex exec results are JSON: their newlines arrive escaped.
		const text = raw.includes("\\n") ? raw.replace(/\\n/g, "\n") : raw;
		for (const match of text.matchAll(COMMIT))
			if (!this.commits.has(match[2]!))
				this.commits.set(match[2]!, cleanFactText(match[3]!, 140));
		for (const match of text.matchAll(ARTIFACT_URL))
			this.artifacts.add(match[0]);
		for (const match of text.matchAll(OUTPUT))
			this.outputs.add(match[1]!.toLowerCase());
		if (failed) {
			this.facts.errorCount++;
			const error = errorLine(text);
			if (error && this.facts.errors.length < 40)
				this.facts.errors.push({ head, error });
		}
	}

	tool(name: string, input: TranscriptRow | string | undefined) {
		this.facts.toolCalls++;
		const value: TranscriptRow =
			typeof input === "object" && input ? input : {};
		const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
		if (mcp) {
			const server = mcp[1]!
				.replace(/^plugin_[^_]+_/, "")
				.replace(/^claude_ai_/, "");
			if (mcp[2] === "code" && typeof value.code === "string") {
				bump(this.facts.mcp, `${server}.code`);
				this.callables(value.code);
				this.ids(value.code);
			} else bump(this.facts.mcp, `${server}.${mcp[2]}`);
			if (typeof value.url === "string") this.url(value.url);
			bump(this.facts.tools, "mcp");
			return;
		}
		bump(this.facts.tools, name);
		switch (name) {
			case "Bash":
			case "bash":
				if (typeof value.command === "string") this.command(value.command);
				break;
			case "Edit":
			case "Write":
			case "MultiEdit":
			case "NotebookEdit":
				this.file(value.file_path ?? value.notebook_path);
				break;
			case "WebFetch":
				this.url(value.url);
				break;
			case "WebSearch":
				if (typeof value.query === "string" && this.facts.searches.length < 12)
					this.facts.searches.push(cleanFactText(value.query, 120));
				break;
			case "Skill":
				if (typeof value.skill === "string")
					bump(this.facts.skills, value.skill);
				break;
			case "Agent":
			case "Task":
				if (
					typeof value.description === "string" &&
					this.facts.delegated.length < 40
				)
					this.facts.delegated.push(cleanFactText(value.description, 100));
				break;
			case "Artifact":
				if (typeof value.url === "string") this.artifacts.add(value.url);
				if (typeof value.title === "string")
					this.artifacts.add(`"${cleanFactText(value.title, 80)}"`);
				break;
			case "SendUserFile":
				if (typeof value.file_path === "string")
					this.artifacts.add(basename(value.file_path));
				break;
			default:
				break;
		}
	}

	/** A Codex call: exec scripts and shell commands carry their commands inline. */
	codexTool(name: string, input: unknown) {
		const text =
			typeof input === "string" ? input : JSON.stringify(input ?? "");
		this.facts.toolCalls++;
		bump(this.facts.tools, name);
		if (name === "exec_command" || name === "shell") {
			try {
				const args = JSON.parse(text);
				const cmd = args.cmd ?? args.command;
				this.command(
					Array.isArray(cmd) ? cmd.map(String).join(" ") : String(cmd ?? ""),
				);
			} catch {
				this.command(text);
			}
			return;
		}
		if (name === "spawn_agent" || name === "followup_task") {
			try {
				const args = JSON.parse(text);
				const task =
					args.message ?? args.task ?? args.prompt ?? args.description;
				if (typeof task === "string" && this.facts.delegated.length < 40)
					this.facts.delegated.push(cleanFactText(task, 100));
			} catch {
				/* Not JSON. */
			}
			return;
		}
		for (const match of text.matchAll(
			/exec_command\(\s*\{\s*["']?cmd["']?\s*:\s*(["'`])((?:\\.|(?!\1)[\s\S])*?)\1/g,
		))
			this.command(match[2]!.replace(/\\(.)/g, "$1"));
		for (const match of text.matchAll(/\b(mcp__[\w-]+?)__([\w-]+)/g))
			bump(this.facts.mcp, `${match[1]!.replace(/^mcp__/, "")}.${match[2]}`);
		for (const match of text.matchAll(FILE_MARKER)) this.file(match[1]);
		this.callables(text);
		this.ids(text);
	}

	finish(): SessionFacts {
		const f = this.facts;
		const span = f.from && f.to ? Date.parse(f.to) - Date.parse(f.from) : 0;
		f.activeMinutes = Math.round(Math.min(this.active, span) / 60_000);
		f.asks =
			this.asks.length <= KEEP_ASKS
				? this.asks
				: [...this.asks.slice(0, KEEP_ASKS - 8), ...this.asks.slice(-8)];
		f.lastAgent = f.lastAgent ? cleanFactText(f.lastAgent, 600, "tail") : "";
		f.filesWritten = [...this.files].slice(0, 200);
		f.commits = [...this.commits].map(([sha, subject]) => ({ sha, subject }));
		const seen = new Set(f.commits.map((c) => c.subject));
		for (const subject of this.subjects)
			if (!seen.has(subject)) f.commits.push({ sha: "", subject });
		f.outputs = [...this.outputs];
		f.artifacts = [...this.artifacts].slice(0, 40);
		f.urls = [...this.urls].slice(0, 60);
		f.cliWorkspaces = [...this.workspaces];
		f.repository ??= repositoryOf(f.cwd);
		return f;
	}
}
