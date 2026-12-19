import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OrganizationTarget } from "./agent-context-targets";
import { type ContextDeps, runContext } from "./learn-context";
import { matchBoard } from "./learn-context-board";
import type { Candidate, Json } from "./learn-context-candidates";
import { runReview } from "./learn-review";

const TARGET: OrganizationTarget = {
	workspace: "acme",
	org: "org_acme",
	organization: "org_acme",
	mcpUrl: "https://acme.example/mcp",
};
const OTHER: OrganizationTarget = {
	...TARGET,
	workspace: "other",
	org: "org_other",
	organization: "org_other",
};
const AT = "2026-03-02T10:00:00.000Z";
const SESSIONS = [
	[
		"site",
		"Add pricing FAQ to the public website",
		"Pricing FAQ for the public website",
	],
	["billing", "Fix invoice rounding", "Invoice rounding again"],
	["private", "Replace invoice exports", "Replace invoice export format"],
] as const;

/** Runs the real Code Mode programs against a fake organization. */
class Board {
	items: Array<{ id: string; title: string; disposition: string }> = [];
	inbox: Json[] = [];
	answers: Array<[string, string]> = [];
	me = { id: "Uada0000xyz", name: "Ada Lovelace" };
	finishedWorkError?: string;

	async run(source: string) {
		const work = {
			list_work_items: async ({
				titleContains,
				disposition,
				limit,
				offset = 0,
			}: Json) => {
				if (titleContains && this.finishedWorkError)
					return { ok: false, error: this.finishedWorkError };
				const rows = this.items.filter(
					(item) =>
						(!disposition || item.disposition === disposition) &&
						(!titleContains ||
							item.title.toLowerCase().includes(titleContains)),
				);
				return {
					data: rows.slice(offset, offset + limit),
					pagination: { hasMore: offset + limit < rows.length },
				};
			},
			create_work_interaction: async (input: Json) => {
				const request = {
					id: `request-${this.inbox.length + 1}`,
					version: 1,
					status: "open",
					...input,
				};
				this.inbox.push(request);
				return request;
			},
			list_work_interactions: async ({ states, cursor, limit }: Json) => {
				const rows = this.inbox.filter(
					(request) =>
						request.requestedFrom.id === this.me.id &&
						(!states || states.includes(request.status)),
				);
				const offset = Number(cursor ?? 0);
				const end = offset + limit;
				return {
					data: rows.slice(offset, end).map((request) => ({
						request,
						effectiveState: request.status,
						canRespond: true,
					})),
					hasMore: end < rows.length,
					nextCursor: String(end),
				};
			},
			respond_work_interaction: async ({ requestId, responseKind }: Json) => {
				const request = this.inbox.find(
					(row) =>
						row.id === requestId &&
						row.status === "open" &&
						row.requestedFrom.id === this.me.id,
				);
				if (!request) return { ok: false, error: "conflict" };
				this.answers.push([requestId, responseKind]);
				request.status = "resolved";
				return { response: { metadata: {} } };
			},
		};
		const projects = {
			list_projects: async () => ({
				data: [
					{ id: "p-site", key: "SITE", name: "Public website" },
					{ id: "p-billing", key: "BILLING", name: "Billing and invoices" },
				],
			}),
		};
		return new Function(
			"work",
			"projects",
			"organizations",
			`return (${source})();`,
		)(work, projects, { get_mine: async () => this.me });
	}
}

it("caps finished Work per search term and adds counts from separate searches", async () => {
	const board = new Board();
	board.items = Array.from({ length: 2001 }, (_, i) => ({
		id: `quartz-${i}`,
		title: "Quartz",
		disposition: "completed",
	}));
	board.items.push(
		{ id: "invoice", title: "Invoice", disposition: "completed" },
		{ id: "login", title: "Login", disposition: "cancelled" },
	);
	const candidates = ["Quartz", "Invoice", "Login"].map((title): Candidate => ({
		key: title,
		title,
		kind: "task",
		confidence: 1,
		sessions: [],
		from: AT,
		to: AT,
		goal: false,
	}));
	const { scanned } = await matchBoard(candidates, (source) =>
		board.run(source),
	);
	expect(scanned.completed).toBe(2001);
	expect(scanned.cancelled).toBe(1);
});

describe("context and review", () => {
	let stateDir: string;
	let boards: Map<string, Board>;
	let board: Board;
	let out: string[];
	let deps: ContextDeps;

	beforeEach(() => {
		stateDir = mkdtempSync(join(tmpdir(), "learn-state-"));
		board = new Board();
		boards = new Map([[TARGET.workspace, board]]);
		out = [];
		const transcripts = new Map<string, Json[]>(
			SESSIONS.flatMap(([topic, ...titles]) =>
				titles.map((title, i) => {
					const id = `${topic}-${i}`;
					return [
						id,
						[
							{ type: "ai-title", aiTitle: title, sessionId: id },
							{
								type: "user",
								sessionId: id,
								cwd: topic === "private" ? stateDir : tmpdir(),
								uuid: id,
								timestamp: AT,
								message: { role: "user", content: title },
							},
						],
					];
				}),
			),
		);
		deps = {
			stateDir,
			home: join(stateDir, "home"),
			files: [...transcripts.keys()].map((path) => ({
				harness: "claude-code",
				path,
			})),
			readFile: (path) => transcripts.get(path)!,
			targets: new Map(),
			defaultTarget: TARGET,
			originOf: (cwd) =>
				cwd === stateDir ? "https://example.test/team/private.git" : null,
			write: (line) => out.push(line),
			read: async (args, _timeout, source) =>
				boards.get(args[1]!)!.run(source!),
		};
	});

	afterEach(() => rmSync(stateDir, { recursive: true, force: true }));

	it("validates all proposal numbers before answering across organizations", async () => {
		const other = new Board();
		boards.set(OTHER.workspace, other);
		await runContext(["--no-model"], deps);
		await runContext(["--no-model"], { ...deps, defaultTarget: OTHER });

		await runReview(["--json"], deps);
		expect(out.join("\n")).toContain(`3. ${other.inbox[0]!.subject}`);
		await expect(
			runReview(["--accept", "1", "--reject", "5"], deps),
		).rejects.toThrow("No proposal 5");
		await expect(
			runReview(["--accept", "1,3", "--reject", "3"], deps),
		).rejects.toThrow("Proposal 3 is both accepted and rejected");
		expect([...board.answers, ...other.answers]).toEqual([]);

		await runReview(["--accept", "3", "--json"], deps);
		expect(board.answers).toEqual([]);
		expect(other.answers).toEqual([[other.inbox[0]!.id, "handoff_accepted"]]);
	});

	it("reports a failed finished Work listing with its original detail", async () => {
		board.finishedWorkError = "board unavailable";
		expect(await runContext(["--no-model", "--dry-run", "--json"], deps)).toBe(
			2,
		);
		expect(out.at(-1)).toContain(
			"listing Work Items failed: board unavailable",
		);
	});

	it("reports an incomplete inbox only when more pages remain at the limit", async () => {
		const unrelated = { requestedFrom: board.me, status: "open" };
		board.inbox = Array.from({ length: 3000 }, () => unrelated);
		await runReview(["--json"], deps);
		expect(JSON.parse(out.at(-1)!)).toEqual({});

		board.inbox.push(unrelated);
		await runReview([], deps);
		expect(out.at(-1)).toContain("more pages after the 30-page limit");
		expect(await runContext(["--no-model"], deps)).toBe(2);
		expect(board.inbox).toHaveLength(3001);
	});

	it("collects proposals from routed sessions and keeps each member's decisions separate", async () => {
		await runContext(["--no-model", "--json"], deps);
		expect(JSON.parse(out.at(-1)!).unrouted.unboundRepository).toEqual({
			private: 2,
		});
		expect(
			board.inbox.map((request) => request.metadata.proposal.item.title).sort(),
		).toEqual([SESSIONS[0][1], SESSIONS[1][1]].sort());
		await runReview(["--reject", "all", "--json"], deps);

		board.me = { id: "Ugrace000", name: "Grace Hopper" };
		await runContext(["--no-model"], deps);
		const own = board.inbox.slice(2);
		expect(own.map((request) => request.requestedFrom.id)).toEqual([
			board.me.id,
			board.me.id,
		]);
		const intentIds = board.inbox.map(
			(request) => request.metadata.proposal.item.sourceIntentId,
		);
		expect(new Set(intentIds).size).toBe(4);
		await runContext(["--no-model"], deps);
		expect(board.inbox).toHaveLength(4);

		await runReview(["--accept", "all", "--json"], deps);
		expect(board.answers).toEqual([
			[board.inbox[0]!.id, "handoff_declined"],
			[board.inbox[1]!.id, "handoff_declined"],
			[own[0]!.id, "handoff_accepted"],
			[own[1]!.id, "handoff_accepted"],
		]);
		await runContext(["--no-model"], deps);
		expect(board.inbox).toHaveLength(4);
	});
});
