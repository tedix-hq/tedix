import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type OrganizationTarget } from "./agent-context-targets";
import { runContext } from "./learn-context";
import { boardMatchSource, matchBoard } from "./learn-context-board";
import type { Candidate } from "./learn-context-candidates";
import { statePath, writeState } from "./learn-context-notes";
import { runReview } from "./learn-review";
const TARGET: OrganizationTarget = {
	status: "bound",
	workspace: "acme",
	org: "org_acme",
	organization: "org_acme",
	mcpUrl: "https://acme.example/mcp",
} as OrganizationTarget;
const T = (day: number, minute = 0) =>
	`2026-03-${String(day).padStart(2, "0")}T10:${String(minute).padStart(2, "0")}:00.000Z`;

function claudeSession(id: string, title: string, asks: string[], day: number) {
	return [
		{ type: "ai-title", aiTitle: title, sessionId: id },
		...asks.flatMap((ask, i) => [
			{
				type: "user",
				sessionId: id,
				cwd: tmpdir(),
				uuid: `${id}-${i}`,
				timestamp: T(day, i * 2),
				message: { role: "user", content: ask },
			},
			{
				type: "assistant",
				sessionId: id,
				timestamp: T(day, i * 2 + 1),
				message: {
					id: `${id}-a${i}`,
					content: [{ type: "text", text: "Done." }],
				},
			},
		]),
	];
}

/** An in-memory board the Code Mode programs run against. */
class Board {
	items: any[] = [];
	created: any[] = [];
	finishedWorkError?: string;
	/** Work interactions, answered as the server does (see work-interactions.ts). */
	interactions: any[] = [];
	constructor(
		public projectRows: any[],
		public me = { id: "Uada0000xyz", name: "Ada Lovelace" },
	) {}
	async run(source: string) {
		const work = {
			list_work_items: async (input: any) => {
				if (input.titleContains && this.finishedWorkError)
					return { ok: false, error: this.finishedWorkError };
				let rows = this.items.filter(
					(r) =>
						(!input.disposition || r.disposition === input.disposition) &&
						(!input.projectId || r.projectId === input.projectId) &&
						(!input.titleContains ||
							r.title
								.toLowerCase()
								.includes(input.titleContains.toLowerCase())),
				);
				const offset = input.offset ?? 0;
				const page = rows.slice(offset, offset + input.limit);
				rows = page;
				return {
					data: rows,
					pagination: { hasMore: offset + input.limit < this.items.length },
				};
			},
			create_work_items: async (input: any) => {
				const row = {
					id: `w-${this.items.length + 1}`,
					disposition: "proposed",
					parentWorkItemId: null,
					createdAt: T(20),
					...input,
				};
				this.items.push(row);
				this.created.push(row);
				return { id: row.id };
			},
			create_work_interaction: async (input: any) => {
				const request = {
					id: `00000000-0000-4000-8000-${String(this.interactions.length + 1).padStart(12, "0")}`,
					version: 1,
					status: "open",
					...input,
				};
				this.interactions.push(request);
				return request;
			},
			list_work_interactions: async (input: any) => {
				const rows = this.interactions.filter(
					(r) =>
						r.requestedFrom.id === this.me.id &&
						(!input.states || input.states.includes(r.status)),
				);
				const offset = Number(input.cursor ?? 0);
				const next = offset + input.limit;
				const hasMore = next < rows.length;
				return {
					data: rows.slice(offset, next).map((request) => ({
						request,
						effectiveState: request.status,
						canRespond: true,
					})),
					hasMore,
					nextCursor: hasMore ? String(next) : null,
				};
			},
			respond_work_interaction: async (input: any) => {
				const request = this.interactions.find((r) => r.id === input.requestId);
				if (!request || request.status !== "open")
					return { ok: false, error: "conflict" };
				const ids: string[] = [];
				if (input.responseKind === "handoff_accepted") {
					const { proposal } = request.metadata;
					const make = async (item: any, parent?: string) => {
						const existing = this.items.find(
							(r) => r.sourceIntentId === item.sourceIntentId,
						);
						if (existing) return existing.id;
						return (
							await work.create_work_items({
								...item,
								projectId: proposal.projectId,
								...(parent ? { parentWorkItemId: parent } : {}),
							})
						).id;
					};
					ids.push(await make(proposal.item, proposal.parentWorkItemId));
					for (const child of proposal.children)
						ids.push(await make(child, ids[0]));
				}
				request.status = "resolved";
				request.version++;
				return {
					request,
					response: {
						responseKind: input.responseKind,
						metadata: { ...input.metadata, workItemIds: ids },
					},
				};
			},
		};
		const projects = {
			list_projects: async () => ({
				data: this.projectRows,
				pagination: { hasMore: false },
			}),
		};
		const user = { get_mine: async () => this.me };
		const program = new Function(
			"work",
			"projects",
			"organizations",
			`return (${source})();`,
		);
		return program(work, projects, user);
	}
}

const PROJECTS = [
	{
		id: "p-site",
		key: "SITE",
		name: "Public website",
		status: "active",
		description: "Landing pages and docs",
	},
	{
		id: "p-billing",
		key: "BILLING",
		name: "Billing and invoices",
		status: "active",
		description: null,
	},
];

it("sums scanned finished Work across three jobs for six candidates", async () => {
	const board = new Board(PROJECTS);
	const candidates = [
		"invoice",
		"pricing",
		"search",
		"export",
		"login",
		"theme",
	].map((title): Candidate => ({
		key: title,
		title,
		kind: "task",
		confidence: 1,
		sessions: [],
		from: T(1),
		to: T(1),
		goal: false,
	}));
	board.items = [
		...candidates.map(({ title }) => ({
			id: `completed-${title}`,
			title,
			disposition: "completed",
		})),
		{ id: "cancelled", title: "invoice", disposition: "cancelled" },
		{ id: "proposed", title: "invoice", disposition: "proposed" },
		{ id: "accepted", title: "pricing", disposition: "accepted" },
	];

	const { scanned } = await matchBoard(candidates, (source) =>
		board.run(source),
	);
	expect(scanned).toEqual({
		completed: 6,
		cancelled: 1,
		proposed: 1,
		accepted: 1,
		projects: PROJECTS.length,
	});
});

describe("context and review", () => {
	const rows: Record<string, any[]> = {
		a: claudeSession(
			"s-a",
			"Add pricing FAQ to the public website",
			["add a pricing FAQ section to the public website"],
			2,
		),
		b: claudeSession(
			"s-b",
			"Pricing FAQ for the public website",
			["the website pricing FAQ needs three more questions"],
			3,
		),
		c: claudeSession(
			"s-c",
			"Fix invoice rounding",
			["fix the rounding of invoice totals"],
			4,
		),
		d: claudeSession(
			"s-d",
			"Invoice rounding again",
			["invoice totals rounding is still off"],
			5,
		),
	};
	const files = Object.keys(rows).map((path) => ({
		harness: "claude-code" as const,
		path,
	}));

	function deps(board: Board, stateDir: string, out: string[]) {
		return {
			files,
			readFile: (path: string) => rows[path]!,
			home: "/nonexistent-home",
			targets: new Map(),
			defaultTarget: TARGET,
			originOf: () => null,
			stateDir,
			write: (line: string) => out.push(line),
			read: async (args: string[], _timeout: number, source?: string) => {
				expect(args).toEqual([
					"-w",
					"acme",
					"--organization",
					"org_acme",
					"code",
				]);
				return board.run(source!);
			},
		};
	}

	it("uses one set of proposal numbers and validates it before answering", async () => {
		const stateDir = mkdtempSync(join(tmpdir(), "learn-state-"));
		const second = {
			...TARGET,
			workspace: "other",
			org: "org_other",
			organization: "org_other",
		};
		const out: string[] = [];
		const responses: Array<[string, string, string]> = [];
		const adapters = {
			stateDir,
			defaultTarget: undefined,
			write: (line: string) => out.push(line),
			read: async (args: string[], _timeout: number, source?: string) => {
				const workspace = args[1]!;
				const count = workspace === "acme" ? 3 : 2;
				if (source!.includes("list_work_interactions")) {
					return {
						rows: Array.from({ length: count }, (_, i) => ({
							id: String(i + 1),
							version: 1,
							key: String(i + 1),
							subject: `${workspace} proposal ${i + 1}`,
						})),
					};
				}
				return new Function("work", `return (${source})();`)({
					respond_work_interaction: async (input: {
						requestId: string;
						responseKind: string;
					}) => {
						responses.push([workspace, input.requestId, input.responseKind]);
						return { response: { metadata: { workItemIds: [] } } };
					},
				});
			},
		};
		try {
			for (const target of [TARGET, second]) {
				writeState(statePath(target, stateDir), {
					version: 1,
					target,
					userId: null,
					userName: null,
					generatedAt: T(20),
					proposals: [],
					unplaced: [],
					tracked: [],
					decided: {},
				});
			}
			await runReview(["--json"], adapters);
			expect(out.join("\n")).toContain("4. other proposal 1");
			await expect(
				runReview(["--accept", "3", "--reject", "6"], adapters),
			).rejects.toThrow("No proposal 6");
			await expect(
				runReview(["--accept", "3,4", "--reject", "4"], adapters),
			).rejects.toThrow("Proposal 4 is both accepted and rejected");
			expect(responses).toEqual([]);
			expect(await runReview(["--accept", "3", "--json"], adapters)).toBe(0);
			expect(responses).toEqual([["acme", "3", "handoff_accepted"]]);
		} finally {
			rmSync(stateDir, { recursive: true, force: true });
		}
	});

	it("caps the finished Work search at 2,000 rows per term", async () => {
		const board = new Board(PROJECTS);
		board.items = Array.from({ length: 2001 }, (_, i) => ({
			id: `w-${i}`,
			title: "Quartz",
			disposition: "completed",
		}));
		const result = await board.run(
			boardMatchSource({
				candidates: [{ k: "quartz", t: "Quartz" }],
				dispositions: ["completed"],
				projects: false,
			}),
		);
		expect(result.scanned.completed).toBe(2000);
	});

	it("reports a failed finished Work listing with its original detail", async () => {
		const board = new Board(PROJECTS);
		board.finishedWorkError = "board unavailable";
		const out: string[] = [];
		const result = await runContext(
			["--no-model", "--dry-run", "--json"],
			deps(board, "/nonexistent-state", out),
		);
		expect(result).toBe(2);
		expect(out.join("\n")).toContain(
			"listing Work Items failed: board unavailable",
		);
	});

	it("reports an incomplete inbox only when there are more pages after page 30", async () => {
		const board = new Board(PROJECTS);
		const stateDir = mkdtempSync(join(tmpdir(), "learn-state-"));
		const out: string[] = [];
		const adapters = deps(board, stateDir, out);
		const unrelated = { requestedFrom: board.me, status: "open" };
		try {
			// Other handoffs can fill every page before the first learn proposal.
			board.interactions = Array.from({ length: 3000 }, () => unrelated);
			await runReview(["--json"], adapters);
			expect(out.pop()).toBe("{}");

			board.interactions.push(unrelated);
			await runReview(["--json"], adapters);
			expect(Object.values(JSON.parse(out.pop()!))).toEqual([
				{ truncated: true },
			]);

			await runReview([], adapters);
			expect(out.join("\n")).toContain("more pages after the 30-page limit");
			expect(out.join("\n")).not.toContain("No proposals to review");

			expect(await runContext(["--no-model"], adapters)).toBe(2);
			expect(board.interactions).toHaveLength(3001);
		} finally {
			rmSync(stateDir, { recursive: true, force: true });
		}
	});

	it("keeps a new member's proposals and decisions in their own inbox on a shared machine", async () => {
		const board = new Board(PROJECTS);
		const stateDir = mkdtempSync(join(tmpdir(), "learn-state-"));
		const out: string[] = [];
		await runContext(["--no-model"], deps(board, stateDir, out));
		await runReview(["--reject", "all"], deps(board, stateDir, out));
		const firstMember = board.me;
		const earlier = [...board.interactions];

		board.me = { id: "Ugrace000", name: "Grace Hopper" };
		await runContext(["--no-model"], deps(board, stateDir, out));
		const own = board.interactions.slice(earlier.length);
		expect(own).toHaveLength(2);
		expect(own.every((r) => r.requestedFrom.id === board.me.id)).toBe(true);
		expect(
			own.every((r) =>
				r.metadata.proposal.item.sourceIntentId.startsWith(
					`learn-context:${board.me.id}:`,
				),
			),
		).toBe(true);
		await runContext(["--no-model"], deps(board, stateDir, out));
		expect(board.interactions).toHaveLength(4);

		await runReview(["--accept", "all"], deps(board, stateDir, out));
		expect(board.created).toHaveLength(2);
		expect(board.created.every((r) => r.description.includes("Grace's"))).toBe(
			true,
		);
		expect(
			earlier.every(
				(r) => r.requestedFrom.id === firstMember.id && r.status === "resolved",
			),
		).toBe(true);
		await runContext(["--no-model"], deps(board, stateDir, out));
		expect(board.interactions).toHaveLength(4);
		expect(board.created).toHaveLength(2);
	});
});
