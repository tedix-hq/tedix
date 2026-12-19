/**
 * `tedix learn analyze-sessions`: the whole-session pass next to
 * `import-sessions`. Where the importer keeps (agent message, reply) pairs,
 * this reads each local Claude Code and Codex session end to end and keeps
 * three signals that only show across sessions:
 *
 * 1. repeated requests: near-identical asks typed again and again, which are
 *    candidates for a skill or a command;
 * 2. friction hotspots: tool errors, retry loops, permission denials and long
 *    stalls that recur, which are candidates for automation or a hook. These
 *    are deterministic counts; no model is involved;
 * 3. decisions: "we go with X because Y" statements, extracted by the
 *    person's own local `claude` CLI from redacted candidates and deduplicated.
 *
 * Each organization (routed exactly as the importer routes, never guessed)
 * gets one Work Item per signal whose description is the ranked top ten.
 * Only counts and short redacted paraphrases leave the machine, and a re-run
 * updates the same three items.
 */
import { unknownOptionError } from "./unknown-option";
import { createHash } from "node:crypto";
import {
	defaultOrganizationTarget,
	type OrganizationTarget,
} from "./agent-context-targets";
import { repositoryTargetsByOrigin } from "./agent-context-git";
import { asciiJson } from "./hooks/agent-status-report";
import { cliRead } from "./hooks/cli-json-read";
import {
	decisionCandidates,
	decisionLog,
	extractDecisions,
} from "./learn-analyze-decisions";
import { localModel, type RunModel } from "./learn-analyze-models";
import { type Ask, day, rankAll, type Ranked } from "./learn-analyze-rank";
import {
	claudeSignals,
	codexSignals,
	type ToolEvent,
} from "./learn-analyze-signals";
import {
	emptyUnrouted,
	routedTarget,
	sessionLocator,
	targetKey,
	type Unrouted,
} from "./learn-location";
import { parseLearningDate, type LearnDeps } from "./learn-options";
import { parseLines, type SessionFile, sessionFiles } from "./learn-sessions";

type Json = Record<string, any>;
type Harness = SessionFile["harness"];

const sha = (value: string) =>
	createHash("sha256").update(value).digest("hex").slice(0, 16);

export const CATEGORIES = {
	requests: {
		title:
			"Session analysis: repeated requests to turn into skills or commands",
		intent: "session-analysis:repeated-requests:v1",
		intro:
			"Requests typed again and again in local agent sessions. Each is a candidate for a skill or a slash command.",
	},
	friction: {
		title: "Session analysis: friction hotspots to automate or hook",
		intent: "session-analysis:friction-hotspots:v1",
		intro:
			"Tool errors, retry loops, permission denials and long stalls that recur across local agent sessions. Each is a candidate for automation, a hook or a permission rule.",
	},
	decisions: {
		title: "Session analysis: decision log",
		intent: "session-analysis:decision-log:v1",
		intro:
			"Decisions stated in local agent sessions (we go with X because Y), deduplicated, with the session and time they were said.",
	},
} as const;
export type Category = keyof typeof CATEGORIES;

export interface TargetAnalysis {
	target: OrganizationTarget;
	sessions: Record<Harness, number>;
	from: string;
	to: string;
	asks: Ask[];
	tools: Array<{ sessionId: string; tools: ToolEvent[] }>;
}

export interface AnalyzePlan {
	files: number;
	skippedSessions: number;
	byTarget: Map<string, TargetAnalysis>;
	unrouted: Unrouted;
}

export function planAnalysis(input: {
	files: SessionFile[];
	since?: string;
	targets: Map<string, OrganizationTarget>;
	defaultTarget: OrganizationTarget | undefined;
	originOf?: (directory: string) => string | null | undefined;
	read?: (path: string) => Json[];
}): AnalyzePlan {
	const plan: AnalyzePlan = {
		files: input.files.length,
		skippedSessions: 0,
		byTarget: new Map(),
		unrouted: emptyUnrouted(),
	};
	const read = input.read ?? parseLines;
	const locate = sessionLocator(input.originOf);
	const seenAsks = new Set<string>();
	const seenTools = new Set<string>();
	const since = input.since ?? "";
	for (const file of input.files) {
		let rows: Json[];
		try {
			rows = read(file.path);
		} catch {
			continue;
		}
		const signals =
			file.harness === "codex" ? codexSignals(rows) : claudeSignals(rows);
		if (!signals) {
			plan.skippedSessions++;
			continue;
		}
		// Forks and resumed sessions replay turns: count each moment once.
		const asks = signals.asks.filter((ask) => {
			const key = `${signals.harness}\n${ask.at}\n${sha(ask.text)}`;
			if (ask.at < since || seenAsks.has(key)) return false;
			seenAsks.add(key);
			return true;
		});
		const tools = signals.tools.filter((tool) => {
			const key = `${signals.harness}\n${tool.at}\n${tool.head}`;
			if (tool.at < since || seenTools.has(key)) return false;
			seenTools.add(key);
			return true;
		});
		if (!asks.length && !tools.length) continue;
		const target = routedTarget(locate(signals), input, plan.unrouted, 1);
		if (!target) continue;
		const key = targetKey(target);
		const bucket = plan.byTarget.get(key) ?? {
			target,
			sessions: { "claude-code": 0, codex: 0 },
			from: "",
			to: "",
			asks: [],
			tools: [],
		};
		plan.byTarget.set(key, bucket);
		bucket.sessions[signals.harness]++;
		for (const at of [...asks, ...tools].map((e) => e.at)) {
			if (!bucket.from || at < bucket.from) bucket.from = at;
			if (at > bucket.to) bucket.to = at;
		}
		bucket.asks.push(
			...asks.map((ask) => ({ ...ask, session: signals.sessionId })),
		);
		bucket.tools.push({ sessionId: signals.sessionId, tools });
	}
	return plan;
}

const DESCRIPTION_LIMIT = 9500;

/** The shared part of a category's item: what the list is and how it is kept. */
export function categoryIntro(category: Category): string {
	return [
		CATEGORIES[category].intro,
		"",
		"Each person's tedix learn analyze-sessions run replaces only their own section below. Counts and short redacted paraphrases only; no transcript leaves the machine.",
	].join("\n");
}

/** One person's section body: where it came from, then the ranked list. */
export function renderDescription(
	_category: Category,
	analysis: Pick<TargetAnalysis, "sessions" | "from" | "to">,
	entries: Ranked[],
	limit = DESCRIPTION_LIMIT / 2,
): string {
	const total = analysis.sessions["claude-code"] + analysis.sessions.codex;
	const header = [
		`Source: ${total} local sessions (${analysis.sessions["claude-code"]} Claude Code, ${analysis.sessions.codex} Codex), ${day(analysis.from)} to ${day(analysis.to)}.`,
		"",
	];
	if (!entries.length)
		return [...header, "Nothing met the threshold yet."].join("\n");
	const lines: string[] = [];
	let size = header.join("\n").length;
	entries.forEach((entry, i) => {
		const line = `${i + 1}. ${entry.label} (${entry.count} times in ${entry.sessions} sessions, last ${entry.last}${entry.note ? `; ${entry.note}` : ""})`;
		if (size + line.length + 1 > limit) return;
		size += line.length + 1;
		lines.push(line);
	});
	return [...header, ...lines].join("\n");
}

/**
 * A shared list with one section per person: replace (or add) the caller's
 * section and keep everyone else's as written. A list from before sections
 * existed is kept as "Earlier list". Runs locally and, verbatim, inside the
 * Code Mode program, so it is self-contained JavaScript.
 */
export function spliceSection(
	previous: string,
	intro: string,
	heading: string,
	section: string,
	limit: number,
): string {
	const isHeading = (line: string) =>
		/^## .+ \([A-Za-z0-9_-]{8}\)$/.test(line) || line === "## Earlier list";
	const text = String(previous || "");
	const lines = text.split("\n");
	const first = lines.findIndex(isHeading);
	const sections: string[][] = [];
	if (first < 0) {
		const body = text.split("\n\n").slice(1).join("\n\n").trim();
		if (body) sections.push(["## Earlier list", body]);
	} else {
		for (const line of lines.slice(first)) {
			if (isHeading(line)) sections.push([line]);
			else sections[sections.length - 1]!.push(line);
		}
	}
	const tag = heading.slice(heading.lastIndexOf("("));
	const mine = (part: string[]) => part[0]!.endsWith(tag);
	const others = sections.filter((part) => !mine(part));
	const otherText = others.map((part) => part.join("\n").trim()).join("\n\n");
	const room = limit - intro.length - otherText.length - 8;
	let own = `${heading}\n${section}`;
	if (own.length > room)
		own = own.slice(0, Math.max(heading.length, room)).replace(/\n[^\n]*$/, "");
	const parts = sections.map((part) =>
		mine(part) ? own : part.join("\n").trim(),
	);
	if (!sections.some(mine)) parts.push(own);
	return [intro, ...parts].join("\n\n");
}

/** Every category title starts with this; it stays under D1's 50-byte LIKE limit. */
const TITLE_PREFIX = "Session analysis";

/**
 * Code Mode program: find the shared item by intent or title, then write the
 * caller's own section into it (or create it with that section).
 */
export function syncSource(want: {
	title: string;
	intent: string;
	intro: string;
	section: string;
	projectId: string | null;
	create: boolean;
}): string {
	return `async () => {
	const want = ${asciiJson(want)};
	const spliceSection = ${spliceSection.toString()};
	let me = null;
	try { me = await organizations.get_mine({}); } catch {}
	if (!me || !me.id) return { ok: false, error: "your profile could not be read; a section needs your identity" };
	const heading = "## " + (String(me.name || "").trim() || "Member") + " (" + String(me.id).slice(0, 8) + ")";
	const describe = (previous) => spliceSection(previous, want.intro, heading, want.section, ${DESCRIPTION_LIMIT});
	const page = await work.list_work_items({ titleContains: ${JSON.stringify(TITLE_PREFIX)}, limit: 100, _fields: ["data.id", "data.title", "data.disposition", "data.sourceIntentId", "data.description"] });
	// A failed read must never fall through to a create.
	if (page?.ok === false || !Array.isArray(page?.data)) return { ok: false, error: "listing Work Items failed: " + String(page?.error ?? "no data") };
	const rows = page.data.filter((r) => r.sourceIntentId === want.intent || r.title === want.title);
	const row = rows.find((r) => r.disposition !== "cancelled");
	if (row) {
		const description = describe(row.description);
		if (row.description === description) return { id: row.id, action: "unchanged" };
		await work.update_work_item_specification({ id: row.id, description });
		return { id: row.id, action: "updated" };
	}
	if (rows.length) return { id: rows[0].id, action: "cancelled; left alone" };
	if (!want.create) return { id: null, action: "nothing to report" };
	if (!want.projectId) return { id: null, action: "needs --project" };
	const made = await work.create_work_items({ title: want.title, description: describe(""), workKind: "research", priority: "normal", projectId: want.projectId, sourceIntentId: want.intent });
	return { id: made.id, action: "created" };
}`;
}

function parseOptions(args: string[]) {
	const options = {
		dryRun: false,
		json: false,
		noModel: false,
		since: undefined as string | undefined,
		projects: [] as string[],
	};
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		const value = () => {
			const next = args[++i];
			if (!next || next.startsWith("--"))
				throw new Error(`${arg} needs a value`);
			return next;
		};
		if (arg === "--dry-run") options.dryRun = true;
		else if (arg === "--json") options.json = true;
		else if (arg === "--no-model") options.noModel = true;
		else if (arg === "--since") {
			const since = parseLearningDate(value(), "--since");
			options.since = since.toISOString();
		} else if (arg === "--project") options.projects.push(value());
		else
			throw unknownOptionError("learn analyze-sessions", arg, [
				"--dry-run",
				"--json",
				"--no-model",
				"--since",
				"--project",
			]);
	}
	return options;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** `--project <target>=<id>` per organization, or a bare id for the only one. */
export function projectFor(
	key: string,
	projects: string[],
	targetCount: number,
): string | null {
	for (const entry of projects) {
		const at = entry.lastIndexOf("=");
		const [scope, id] =
			at < 0 ? [null, entry] : [entry.slice(0, at), entry.slice(at + 1)];
		if (!UUID.test(id))
			throw new Error(`--project needs a project id, got ${id}`);
		if (scope === key || (scope === null && targetCount === 1)) return id;
	}
	return null;
}

export interface AnalyzeDeps extends LearnDeps {
	runModel?: RunModel;
	files?: SessionFile[];
	readFile?: (path: string) => Json[];
	originOf?: (directory: string) => string | null | undefined;
}

export async function runAnalyzeSessions(
	args: string[],
	deps: AnalyzeDeps = {},
): Promise<number> {
	const write = deps.write ?? ((line: string) => console.log(line));
	const options = parseOptions(args);
	const plan = planAnalysis({
		files: deps.files ?? sessionFiles(deps.home),
		since: options.since,
		targets: deps.targets ?? repositoryTargetsByOrigin(),
		defaultTarget:
			"defaultTarget" in deps
				? deps.defaultTarget
				: defaultOrganizationTarget(),
		read: deps.readFile,
		originOf: deps.originOf,
	});
	const runModel = deps.runModel ?? localModel()?.run ?? null;
	const read = deps.read ?? cliRead;
	const report: Json = {
		files: plan.files,
		skippedSessions: plan.skippedSessions,
		unrouted: plan.unrouted,
		targets: {},
	};
	let failed = false;
	for (const [key, analysis] of plan.byTarget) {
		let decisions: Ranked[] | null = null;
		let candidates = 0;
		if (!options.noModel && runModel) {
			const found = decisionCandidates(analysis.asks);
			candidates = found.length;
			decisions = decisionLog(await extractDecisions(found, runModel));
		}
		const ranked = rankAll(analysis, decisions);
		const entry: Json = {
			sessions: analysis.sessions,
			from: day(analysis.from),
			to: day(analysis.to),
			decisionCandidates: candidates,
			...ranked,
		};
		report.targets[key] = entry;
		if (options.dryRun) continue;
		const projectId = projectFor(key, options.projects, plan.byTarget.size);
		const command = [
			"-w",
			analysis.target.workspace,
			...(analysis.target.organization
				? ["--organization", analysis.target.organization]
				: []),
			"code",
		];
		entry.workItems = {};
		for (const category of Object.keys(ranked) as Category[]) {
			const entries = ranked[category]!;
			const source = syncSource({
				title: CATEGORIES[category].title,
				intent: CATEGORIES[category].intent,
				intro: categoryIntro(category),
				section: renderDescription(category, analysis, entries),
				projectId,
				create: entries.length > 0,
			});
			try {
				const result = await read(command, 120_000, source);
				if (result.ok === false)
					throw new Error(String(result.error ?? "tool call failed"));
				entry.workItems[category] = result;
			} catch (error) {
				failed = true;
				entry.workItems[category] = {
					error: (error instanceof Error ? error.message : String(error)).slice(
						0,
						200,
					),
				};
			}
		}
	}
	write(
		options.json ? JSON.stringify(report) : JSON.stringify(report, null, 2),
	);
	return failed ? 2 : 0;
}
