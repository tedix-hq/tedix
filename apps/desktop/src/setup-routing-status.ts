import { statSync } from "node:fs";
import { log } from "./log";
import { changed, must, safe, steps, tedix } from "./setup-runtime";
import {
	organization,
	readConnectionGrants,
	scopeArgs,
	signedIn,
} from "./setup-sign-ins";
import { readToolFacts } from "./setup-tools";
import { findTedix, lastLine } from "./shell";

/**
 * Which coding tool takes which kind of task, in the order runners read the
 * rules. `tools` are executor ids, first choice first.
 */
export interface Routing {
	rules: { kind: string; tools: string[] }[];
	/** The file on this Mac the rules come from; null for Tedix's default. */
	file: string | null;
	/** When that file last changed, ISO time. */
	changedAt?: string;
	/**
	 * Tools held back by their own limit, by executor id: why, in plain
	 * words without the tool's name. Absent with older command-line tools.
	 */
	limits?: Record<string, string>;
	/**
	 * What each tool reports about its plan and limits, by executor id:
	 * the plain summary and whether a limit is nearly used up.
	 */
	usage?: Record<string, { text: string; near: boolean }>;
	/**
	 * When Clef picks the tool for each task: what each tool is good at, by
	 * executor id. Absent when the rules decide or no strengths are set.
	 */
	clef?: { tool: string; strengths: string }[];
}

export interface SessionProject {
	id: string;
	name: string;
	/** When the project last changed, for sorting; ISO time or empty. */
	updatedAt: string;
	on: Record<string, boolean>;
}

/** The coding tools whose sessions can show in Tedix, by executor id. */
export const SESSION_TOOLS = [
	"claude-code",
	"codex",
	"cursor",
	"antigravity",
	"devin",
	"opencode",
];

export interface VaultRow {
	id: "pass-cli" | "op";
	name: string;
	found: boolean;
	signedIn: boolean;
	account?: string;
}

export type AgentStatus =
	| { hosts: Record<string, Record<string, unknown>>; vaults: VaultRow[] }
	| { problem: string };
export let agentStatus: AgentStatus | undefined;

export let sessionProjects: SessionProject[] = [];
export let sessionsChosen = false;
export let routing: Routing | undefined;
export let sessionOrganization = "";

export function markSessionsChosen(): void {
	sessionsChosen = true;
}

/** A kind of task in plain words, from what a routing rule matches. */
function taskKind(rule: {
	tags?: unknown;
	sizes?: unknown;
	risks?: unknown;
}): string {
	const list = (value: unknown) =>
		Array.isArray(value)
			? value.filter((v): v is string => typeof v === "string")
			: [];
	const tags = list(rule.tags);
	const sizes = list(rule.sizes);
	const risks = list(rule.risks);
	if (!tags.length && !sizes.length && !risks.length) return "Everything else";
	if (risks.length || sizes.includes("large")) return "Large or risky tasks";
	if (
		sizes.includes("small") ||
		tags.some((tag) => ["mechanical", "formatting", "docs"].includes(tag))
	)
		return "Small routine tasks";
	return `Tasks about ${tags.slice(0, 2).join(" or ")}`;
}

/** Reads which tool takes which tasks; older command-line tools cannot say. */
async function readRouting(): Promise<void> {
	const target = organization();
	const result = await tedix([...scopeArgs(), "lane", "routing", "--json"], {
		timeoutMs: 20_000,
	});
	if (target !== organization()) return;
	try {
		const parsed = JSON.parse(result.output) as {
			path?: unknown;
			policy?: { rules?: unknown; decide?: unknown; tools?: unknown };
			tools?: unknown;
		};
		const parsedTools = Array.isArray(parsed.tools) ? parsed.tools : [];
		const limits = Object.fromEntries(
			parsedTools
				.filter(
					(tool: {
						available?: unknown;
						executor?: unknown;
						description?: unknown;
					}) =>
						tool?.available === false &&
						typeof tool.executor === "string" &&
						typeof tool.description === "string",
				)
				.map((tool: { executor: string; description: string }) => {
					// "Codex: out of credits…" → "Out of credits…"
					const why = tool.description.replace(/^[^:]+:\s*/, "");
					return [tool.executor, why.charAt(0).toUpperCase() + why.slice(1)];
				}),
		);
		const usage = Object.fromEntries(
			parsedTools
				.filter(
					(tool: { executor?: unknown; usage?: unknown }) =>
						typeof tool?.executor === "string" &&
						typeof tool.usage === "string" &&
						tool.usage.length > 0,
				)
				.map(
					(tool: { executor: string; usage: string; nearLimit?: unknown }) => [
						tool.executor,
						{ text: tool.usage, near: tool.nearLimit === true },
					],
				),
		);
		const rules = (
			Array.isArray(parsed.policy?.rules) ? parsed.policy.rules : []
		)
			.map((rule: Record<string, unknown>) => ({
				kind: taskKind(rule),
				tools: (Array.isArray(rule.routes) ? rule.routes : [])
					.map((route: { executor?: unknown }) => String(route?.executor ?? ""))
					.filter(Boolean),
			}))
			.filter((rule) => rule.tools.length);
		const file = typeof parsed.path === "string" ? parsed.path : null;
		let changedAt: string | undefined;
		try {
			if (file) changedAt = statSync(file).mtime.toISOString();
		} catch {
			/* Not there. */
		}
		const strengths = Object.entries(
			parsed.policy?.tools && typeof parsed.policy.tools === "object"
				? (parsed.policy.tools as Record<string, { strengths?: unknown }>)
				: {},
		)
			.map(([tool, value]) => ({
				tool,
				strengths: Array.isArray(value?.strengths)
					? value.strengths
							.filter((s): s is string => typeof s === "string")
							.join(", ")
					: typeof value?.strengths === "string"
						? value.strengths
						: "",
			}))
			.filter((entry) => entry.strengths);
		const clef =
			parsed.policy?.decide !== "rules" && strengths.length >= 2
				? strengths
				: undefined;
		routing = rules.length
			? {
					rules,
					file,
					changedAt,
					limits,
					usage: Object.keys(usage).length ? usage : undefined,
					clef,
				}
			: undefined;
	} catch {
		routing = undefined;
	}
}

/** The running read of the tools' status, so two refreshes share one. */
export let readingStatus: Promise<void> | undefined;
let readingScope = "";
let rereadStatus = false;
export function readAgentStatus(): Promise<void> {
	const nextScope = `${signedIn}:${scopeArgs().join("\u0000")}`;
	if (readingStatus) {
		if (readingScope !== nextScope) rereadStatus = true;
		return readingStatus;
	}
	readingScope = nextScope;
	rereadStatus = false;
	readingStatus = readAgentStatusNow().finally(() => {
		readingStatus = undefined;
		changed();
		if (rereadStatus) void readAgentStatus();
	});
	changed();
	return readingStatus;
}

async function readAgentStatusNow(): Promise<void> {
	const from = Date.now();
	// A failed read of the facts or the routing must not keep every row on
	// "Checking…": the tools' own status still arrives.
	// Each part's time, so a slow check says which part was slow.
	const took: string[] = [];
	const timed = <T>(name: string, work: Promise<T>) =>
		work.finally(() =>
			took.push(`${name} ${Math.round((Date.now() - from) / 1000)} s`),
		);
	const [result] = await Promise.all([
		timed(
			"status",
			tedix(["setup", "agents", "--status", "--json"], { timeoutMs: 150_000 }),
		),
		timed(
			"tools",
			readToolFacts().catch((error: unknown) =>
				log(`setup: tool facts not read (${String(error)})`),
			),
		),
		timed("grants", readConnectionGrants()),
		timed(
			"routing",
			readRouting().catch((error: unknown) =>
				log(`setup: routing not read (${String(error)})`),
			),
		),
	]);
	log(
		`setup: agents checked in ${Math.round((Date.now() - from) / 1000)} s (${took.join(", ")})${result.ok ? "" : ` (${lastLine(safe(result.output)).slice(0, 160)})`}`,
	);
	try {
		const parsed = JSON.parse(result.output) as {
			hosts?: Record<string, unknown>[];
			vaults?: unknown[];
		};
		if (!Array.isArray(parsed.hosts)) throw new Error("no hosts");
		const vaults: VaultRow[] = Array.isArray(parsed.vaults)
			? parsed.vaults
					.filter(
						(entry): entry is Record<string, unknown> =>
							Boolean(entry) && typeof entry === "object",
					)
					.filter((entry) => entry.id === "pass-cli" || entry.id === "op")
					.map((entry) => ({
						id: entry.id as "pass-cli" | "op",
						name: String(entry.name ?? entry.id),
						found: entry.found === true,
						signedIn: entry.signedIn === true,
						...(typeof entry.account === "string" && entry.account
							? { account: entry.account }
							: {}),
					}))
			: [];
		agentStatus = {
			hosts: Object.fromEntries(
				parsed.hosts.map((host) => [String(host.host), host]),
			),
			vaults,
		};
	} catch {
		agentStatus = {
			problem: findTedix()
				? "Tedix cannot check this app yet. It updates itself and checks again when you come back."
				: "Tedix is still setting up this Mac. If this stays, quit and open Tedix again.",
		};
	}
	changed();
}

export async function readSessionProjects(
	step: (key: string, work: () => Promise<string>) => Promise<void>,
): Promise<void> {
	if (
		Object.entries(steps).some(
			([key, ran]) => key.startsWith("sessions") && ran.working,
		)
	)
		return;
	const org = organization();
	sessionOrganization = org;
	sessionProjects = [];
	if (!signedIn || !org) return changed();
	await step("sessions", async () => {
		const selectors = scopeArgs();
		const source = `async () => {
			const listed = [];
			for (let offset = 0; ; offset += 100) {
				const r = await projects.list_projects({limit: 100, offset});
				if (r?.ok === false || !Array.isArray(r?.data)) throw new Error("Could not list projects");
				listed.push(...r.data.filter(p => !p.archivedAt && p.status !== "archived" && p.status !== "done").map(p => ({id: p.id, name: p.name, updatedAt: String(p.updatedAt ?? p.createdAt ?? "")})));
				if (!r.pagination?.hasMore || !r.data.length) break;
			}
			return {projects: listed};
		}`;
		const [catalog, saved] = await Promise.all([
			must(
				tedix([...selectors, "code", source, "--json"], { timeoutMs: 60_000 }),
			),
			must(
				tedix(
					[
						...selectors,
						"setup",
						"agents",
						"context",
						"session-reporting",
						"--state",
						"show",
						"--json",
					],
					{ timeoutMs: 20_000 },
				),
			),
		]);
		const projects = (
			JSON.parse(catalog) as {
				projects: { id: string; name: string; updatedAt: string }[];
			}
		).projects;
		const choices = (
			JSON.parse(saved) as {
				projects: { projectId: string; enabled: boolean; harness?: string }[];
			}
		).projects;
		if (!Array.isArray(projects) || !Array.isArray(choices))
			throw new Error(
				"The command-line tool could not read session reporting. Update it and check again.",
			);
		// A tool's own choice wins over the choice for every tool (the CLI's rule).
		const on = (projectId: string, harness: string) => {
			const rows = choices.filter((choice) => choice.projectId === projectId);
			const own = rows.find((choice) => choice.harness === harness);
			return own
				? own.enabled
				: rows.some((choice) => !choice.harness && choice.enabled);
		};
		if (org === organization()) {
			sessionsChosen = choices.length > 0;
			sessionProjects = projects
				.map((project) => ({
					...project,
					on: Object.fromEntries(
						SESSION_TOOLS.map((harness) => [harness, on(project.id, harness)]),
					),
				}))
				.sort(
					(a, b) =>
						b.updatedAt.localeCompare(a.updatedAt) ||
						a.name.localeCompare(b.name),
				);
		}
		return "";
	});
}
