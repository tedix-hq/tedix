import { createApiPostgresFixture } from "../__tests__/api-postgres";
import * as todayQueries from "./today-context";
import * as openRequestQueries from "./open-work-requests";
import * as conversationIndexQueries from "./conversation-index-reads";
import * as conversationAccessQueries from "../../../kernel/conversation-access";
import * as entityQueries from "@tedix/db/queries/memory-entity-resolution-reads";
import type { DbClient } from "@tedix/db/client";
import * as workflowQueries from "@tedix/db/queries/cognitive/skill-catalog";
import * as appQueries from "@tedix/db/queries/apps";
import * as skillLookups from "@tedix/db/queries/cognitive/skill-lookups";
import * as tediQueries from "@tedix/db/queries/tedi-roster";
import * as workItemQueries from "@tedix/db/queries/work-items/work-item-lists";
import * as memberQueries from "@tedix/db/queries/member-reads";
import * as rationaleQueries from "@tedix/db/queries/rationale-records/list";
import type { kernelRuntimeEvents } from "@tedix/db/schema";
import { organizations } from "@tedix/db/schema-pg/tables/access";
import {
	kernelConversationCapabilities,
	kernelRuntimeEvents as kernelRuntimeEventsTable,
} from "@tedix/db/schema-pg/tables/kernel";
import { orgCapabilities } from "@tedix/db/schema-pg/tables/mcp";
import { memoryFacts } from "@tedix/db/schema-pg/tables/memory";
import { tedis } from "@tedix/db/schema-pg/tables/tedis";
import { workItems } from "@tedix/db/schema-pg/tables/work";
import type { MemoryFact } from "@tedix/db/schema/memory-facts";
import { generateText } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { homeModelPrompt, hydrateHomeHistory } from "./attachment-content";
import {
	storeHomeAttachment,
	resolveHomeAttachments,
} from "../kernel-runtime/attachment-storage";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	stripLocalTerminalContext,
	dedupeConversationHistory,
} from "./context-history";
import { deriveAppCapabilities } from "./context-app-capabilities";
import { assembleHomeContext } from "./context-assembly";
import { rankHomeContextCandidates } from "./context-relevance";
import type { KernelContext } from "./context-types";
import { unresolvedSkillReferences } from "./context-skill-references";
import { SYSTEM_PROMPT_RESERVE_CHARS } from "./context-prompt-limits";
import { SYSTEM_PROMPT } from "./route-prompt";
import {
	renderHomeContextPrompt,
	renderHomeTurnContext,
} from "./context-render";
import type { ContextCandidateRanker } from "./jev-context-ranking";
import {
	CONTEXT_CACHE_TTL_MS,
	KernelContextCache,
} from "../../../kernel/context-cache";

const ORG_ID = "org-1";

afterEach(() => vi.restoreAllMocks());

async function assemble(
	options: Parameters<typeof assembleHomeContext>[2] = {},
	db?: DbClient,
) {
	return assembleHomeContext(db ?? (await createEventsDb([])), ORG_ID, options);
}

/** Migrated Postgres with the organizations these cases seed rows under. */
async function contextFixture(
	onQuery?: (query: string, params: unknown[]) => void,
) {
	const fixture = await createApiPostgresFixture({ onQuery });
	await fixture.seed(
		organizations,
		[ORG_ID, "org-other", "foreign-org"].map((id) => ({
			id,
			name: id,
			slug: id,
		})),
	);
	return fixture;
}

it.each([
	[true, { work: ["mcp:work.write"] }, ["work_items.create"]],
	[true, { work: ["mcp:work.read"] }, undefined],
	[false, { work: ["mcp:work.write"] }, undefined],
	[true, { catalog: ["mcp:catalog.write"] }, ["catalog.install"]],
	[true, {}, undefined],
])(
	"derives routing hints from scoped Code Mode (%s, %j)",
	(codeMode, toolScopes, expected) => {
		expect(
			deriveAppCapabilities({
				metadata: { mcpConfig: { codeMode, toolScopes } },
			} as never),
		).toEqual(expected);
	},
);

it("loads 20 conversation capability references with one capability read", async () => {
	let capabilityReads = 0;
	const { db, engine, seed } = await contextFixture((query) => {
		if (/\bfrom "org_capabilities"/i.test(query)) capabilityReads++;
	});
	const conversationId = "home:capabilities";
	const createdAt = "2026-09-03T12:00:00.000Z";
	const activeReferences = Array.from({ length: 17 }, (_, index) => ({
		capabilityId: `cap-${17 - index}`,
		replayName: `research_${String(index).padStart(2, "0")}`,
	}));
	const references = [
		...activeReferences,
		{ capabilityId: "cap-archived", replayName: "old_process" },
		{ capabilityId: "cap-foreign", replayName: "foreign_process" },
		{ capabilityId: "cap-missing", replayName: "missing_process" },
	];
	await seed(
		orgCapabilities,
		references
			.filter(({ capabilityId }) => capabilityId !== "cap-missing")
			.map(({ capabilityId }) => ({
				id: capabilityId,
				organizationId: capabilityId === "cap-foreign" ? "foreign-org" : ORG_ID,
				name: capabilityId,
				slug: capabilityId,
				paceLayer: "innovation",
				status: capabilityId === "cap-archived" ? "archived" : "active",
				createdAt,
			})),
	);

	// The dangling `cap-missing` reference is a row the foreign key refuses.
	await engine.exec("SET session_replication_role = replica");
	await seed(
		kernelConversationCapabilities,
		references.toReversed().map(({ capabilityId, replayName }) => ({
			id: `ref-${capabilityId}`,
			organizationId: ORG_ID,
			conversationId,
			capabilityId,
			replayName,
			attachedByType: "user",
			attachedById: "operator-1",
			createdAt,
		})),
	);
	await engine.exec("SET session_replication_role = origin");

	const context = await assemble({ conversationId }, db);

	expect(capabilityReads).toBe(1);
	expect(context.conversationCapabilities).toEqual(
		activeReferences.map((reference) => ({
			...reference,
			id: `ref-${reference.capabilityId}`,
			name: reference.capabilityId,
			slug: reference.capabilityId,
			whyPresent: {
				type: "user",
				actorId: "operator-1",
				attachedAt: createdAt,
			},
		})),
	);
	const prompt = renderHomeContextPrompt(context);
	expect(prompt).toContain("research_00");
	expect(prompt).toContain("operator-1");
	expect(prompt).not.toContain("old_process");
});

it("starts independent reads before the tedi roster resolves", async () => {
	let releaseTedis!: (rows: never[]) => void;
	vi.spyOn(tediQueries, "getTedisByOrganization").mockReturnValue(
		new Promise((resolve) => (releaseTedis = resolve)) as never,
	);
	vi.spyOn(appQueries, "getAppsByOrganization").mockResolvedValue([]);
	const workItemsRead = vi
		.spyOn(workItemQueries, "listWorkItems")
		.mockResolvedValue([]);
	const db = await createEventsDb([]);
	const assembly = assemble({ operatorMessage: "what changed?" }, db);
	// A roster barrier before these reads added 4.2 s per production turn.
	await Promise.resolve();
	await Promise.resolve();
	expect(workItemsRead).toHaveBeenCalledOnce();
	releaseTedis([]);
	await assembly;
});

it("includes only active Work Items within the caller organization", async () => {
	const { db, seed } = await contextFixture();
	await seed(
		workItems,
		[
			{ id: "draft", disposition: "proposed", orgId: ORG_ID },
			{ id: "assigned", disposition: "accepted", orgId: ORG_ID },
			{ id: "done", disposition: "completed", orgId: ORG_ID },
			{ id: "closed", disposition: "cancelled", orgId: ORG_ID },
			{ id: "foreign", disposition: "accepted", orgId: "foreign-org" },
		].map((row) => ({
			...row,
			title: row.id,
			admissionSpecRevision: `fixture-spec-${row.id}`,
			createdAt: "2026-06-11T08:00:00.000Z",
		})),
	);

	const context = await assembleHomeContext(db, ORG_ID, {});
	expect(context.workItems.map((item) => item.id).sort()).toEqual([
		"assigned",
		"draft",
	]);
});

describe("assembleHomeContext per-org context cache", () => {
	function spyInventory() {
		return {
			tedis: vi
				.spyOn(tediQueries, "getTedisByOrganization")
				.mockResolvedValue([]),
			apps: vi.spyOn(appQueries, "getAppsByOrganization").mockResolvedValue([]),
			workflows: vi
				.spyOn(workflowQueries, "listKernelWorkflowCatalog")
				.mockResolvedValue([]),
			workItems: vi
				.spyOn(workItemQueries, "listWorkItems")
				.mockResolvedValue([]),
		};
	}

	it("serves the slow-changing inputs from the cache on the next turn and stamps hits, while per-turn inputs are re-read", async () => {
		const spies = spyInventory();
		const contextCache = new KernelContextCache();

		const first = await assemble({ contextCache, operatorMessage: "first" });
		const second = await assemble({ contextCache, operatorMessage: "second" });

		const reads = [spies.tedis, spies.apps, spies.workflows, spies.workItems];
		// Work items are per-turn state and never cached.
		expect(reads.map((spy) => spy.mock.calls.length)).toEqual([1, 1, 1, 2]);

		expect(first.cache?.misses).toEqual(
			expect.arrayContaining(["tedis", "apps", "workflows"]),
		);
		expect(first.cache?.hits).toEqual([]);
		expect(second.cache?.hits).toEqual(
			expect.arrayContaining(["tedis", "apps", "workflows"]),
		);
		expect(second.cache?.misses).toEqual([]);
	});

	it.each([
		["owner", true],
		["admin", true],
		["member", false],
		["viewer", false],
	])("preserves active %s speaker authority as %s", async (role, authority) => {
		spyInventory();
		vi.spyOn(memberQueries, "getMemberByUserId").mockResolvedValue({
			role,
			status: "active",
		} as never);

		const context = await assemble({ descopeUserId: "operator-1" });

		expect(context.speaker).toEqual({ role, approvalAuthority: authority });
	});

	it.each([
		...["owner", "admin"].flatMap((role) =>
			["invited", "deactivated", null, undefined, "unknown"].map(
				(status) => [role, { role, status }, null] as const,
			),
		),
		[
			"admin",
			{ role: "member", status: "active" },
			{ role: "member", approvalAuthority: false },
		] as const,
		["admin", undefined, null] as const,
	])(
		"withholds a warm-cache %s speaker's authority after the member row becomes %j",
		async (role, next, expected) => {
			const spies = spyInventory();
			const member = vi
				.spyOn(memberQueries, "getMemberByUserId")
				.mockResolvedValueOnce({ role, status: "active" } as never)
				.mockResolvedValueOnce(next as never);
			const options = {
				contextCache: new KernelContextCache(),
				descopeUserId: "operator-1",
			};

			const first = await assemble(options);
			const second = await assemble(options);

			expect(first.speaker?.approvalAuthority).toBe(true);
			expect(second.speaker).toEqual(expected);
			expect(member).toHaveBeenCalledTimes(2);
			expect(member.mock.lastCall?.slice(1)).toEqual([ORG_ID, "operator-1"]);
			expect(spies.tedis).toHaveBeenCalledTimes(1);
		},
	);

	it("withholds approval authority when a fresh member read fails after the cache TTL", async () => {
		spyInventory();
		let now = 10_000_000;
		const contextCache = new KernelContextCache({ now: () => now });
		const member = vi
			.spyOn(memberQueries, "getMemberByUserId")
			.mockResolvedValueOnce({ role: "admin", status: "active" } as never)
			.mockRejectedValueOnce(new Error("D1 unavailable"));
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const options = { contextCache, descopeUserId: "operator-1" };

		const first = await assemble(options);
		now += CONTEXT_CACHE_TTL_MS + 1;
		const second = await assemble(options);

		expect(first.speaker?.approvalAuthority).toBe(true);
		expect(second.speaker).toBeNull();
		expect(member).toHaveBeenCalledTimes(2);
		expect(second.cache?.stale).not.toContain("speaker:operator-1");
	});

	it("serves the last good roster when the re-read fails after the TTL", async () => {
		spyInventory()
			.tedis.mockResolvedValueOnce([{ id: "t", slug: "finance" }] as never)
			.mockRejectedValueOnce(new Error("D1 unavailable"));
		vi.spyOn(console, "warn").mockImplementation(() => {});
		let now = 10_000_000;
		const contextCache = new KernelContextCache({ now: () => now });

		await assemble({ contextCache });
		now += CONTEXT_CACHE_TTL_MS + 1;
		const context = await assemble({ contextCache });

		expect(context.tedis.map((tedi) => tedi.slug)).toEqual(["finance"]);
		expect(context.cache?.stale).toEqual(["tedis"]);
	});
});

it("sends the stored image once as a native part on each follow-up, without crossing threads or tenants", async () => {
	const objects = new Map<string, string>();
	const bucket = {
		put: async (key: string, body: string) => void objects.set(key, body),
		get: async (key: string) => {
			const body = objects.get(key);
			return body && { size: body.length, json: async () => JSON.parse(body) };
		},
	} as unknown as R2Bucket;
	const base64 =
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4S8AAAAASUVORK5CYII=";
	const handle = await storeHomeAttachment(bucket, ORG_ID, {
		type: "image",
		fileName: "screen.png",
		mimeType: "image/png",
		content: `data:image/png;base64,${base64}`,
	});
	const imageRow = messageEvent({ content: "", createdAt: at(1) });
	imageRow.payload = { content: "", attachments: [handle] };
	const rows = [imageRow];
	for (const [index, followup] of ["what do you see", "look again"].entries()) {
		const current = messageEvent({
			content: followup,
			createdAt: at(index + 2),
		});
		rows.push(current);
		const context = await assembleHomeContext(
			await createEventsDb(rows),
			ORG_ID,
			{
				conversationId: "home:a",
				excludeMessageId: current.messageId!,
			},
		);
		const history = await hydrateHomeHistory(context.history, (attachments) =>
			resolveHomeAttachments(bucket, ORG_ID, attachments),
		);
		const model = new MockLanguageModelV3({
			doGenerate: async () => ({
				finishReason: "stop",
				usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
				warnings: [],
				content: [{ type: "text", text: "ok" }],
			}),
		});
		await generateText({ model, ...homeModelPrompt(followup, [], history) });
		const prompt = model.doGenerateCalls[0]!.prompt;
		expect(prompt[0]).toMatchObject({
			role: "user",
			content: expect.arrayContaining([
				expect.objectContaining({
					type: "file",
					mediaType: "image/png",
					data: base64,
				}),
			]),
		});
		expect(prompt.at(-1)).toMatchObject({
			role: "user",
			content: [{ type: "text", text: followup }],
		});
		expect(JSON.stringify(prompt).split(base64)).toHaveLength(2);
	}
	for (const [org, conversationId] of [
		[ORG_ID, "home:b"],
		["org-other", "home:a"],
	] as const) {
		const context = await assembleHomeContext(await createEventsDb(rows), org, {
			conversationId,
		});
		expect(context.history).toEqual([]);
	}
});

type KernelRuntimeEventRow = typeof kernelRuntimeEvents.$inferSelect;

async function createEventsDb(
	events: KernelRuntimeEventRow[],
	opts?: { failKernelRuntimeEvents?: boolean; failedReadMessage?: string },
): Promise<DbClient> {
	const fixture = await contextFixture((query) => {
		if (!/^select/i.test(query)) return;
		if (query.includes('"harness_subject_eval_results"')) return;
		if (!query.includes('"kernel_runtime_events"'))
			throw new Error(
				opts?.failedReadMessage ?? "Unexpected table in context test",
			);
		if (opts?.failKernelRuntimeEvents)
			throw new Error("D1_ERROR: private transcript and token");
	});
	await fixture.seed(kernelRuntimeEventsTable, events);
	return fixture.db;
}

let eventSequence = 0;

function messageEvent(input: {
	conversationId?: string;
	kind?: "message.received" | "message.completed";
	content: unknown;
	createdAt: string;
	messageId?: string;
	organizationId?: string;
	/** Provider usage `turn-work.ts` stamps onto every settled assistant step. */
	usage?: { inputTokens: number | null } | null;
}): KernelRuntimeEventRow {
	eventSequence += 1;
	const kind = input.kind ?? "message.received";
	return {
		id: `event-${eventSequence}`,
		organizationId: input.organizationId ?? ORG_ID,
		kind,
		conversationId: input.conversationId ?? "home:a",
		messageId: input.messageId ?? `message-${eventSequence}`,
		payload: {
			role: kind === "message.received" ? "user" : "assistant",
			content: input.content,
			...(input.usage !== undefined ? { usage: input.usage } : {}),
		},
		runtimeBackend: "custom",
		createdAt: input.createdAt,
	} as KernelRuntimeEventRow;
}

function at(second: number): string {
	return `2026-06-11T08:00:${String(second).padStart(2, "0")}.000Z`;
}

describe("assembleHomeContext — conversation history", () => {
	it("replays only valid earlier messages in order, within the requested conversation and organization", async () => {
		const completed = "message.completed" as const;
		const db = await createEventsDb([
			messageEvent({
				kind: completed,
				content: "previous answer",
				createdAt: at(2),
			}),
			messageEvent({ content: "previous question", createdAt: at(1) }),
			messageEvent({
				conversationId: "home:b",
				content: "other",
				createdAt: at(3),
			}),
			messageEvent({
				organizationId: "org-other",
				content: "foreign",
				createdAt: at(4),
			}),
			messageEvent({ content: "   ", createdAt: at(5) }),
			messageEvent({
				kind: completed,
				content: { invalid: true },
				createdAt: at(6),
			}),
			messageEvent({
				content: "current",
				createdAt: at(7),
				messageId: "current:input",
			}),
		]);

		const ctx = await assemble(
			{
				conversationId: "home:a",
				excludeMessageId: "current:input",
			},
			db,
		);
		expect(ctx.history).toEqual([
			{ role: "user", content: "previous question" },
			{ role: "assistant", content: "previous answer" },
		]);
		expect((await assembleHomeContext(db, ORG_ID)).history).toEqual([]);
	});

	it("degrades to an empty history when the transcript read fails (fail-soft, turn never fails)", async () => {
		const db = await createEventsDb([], {
			failKernelRuntimeEvents: true,
			failedReadMessage: "provider failed with private transcript and token",
		});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		const ctx = await assemble(
			{
				conversationId: "home:a",
			},
			db,
		);
		const readDiagnostics = warn.mock.calls
			.map(([entry]) => entry)
			.filter(
				(entry) => (entry as { event?: string })?.event === "read_failed",
			);
		expect(readDiagnostics.length).toBeGreaterThan(0);
		expect(readDiagnostics[0]).toEqual(
			expect.objectContaining({
				component: "kernel.context",
				exception: expect.objectContaining({ type: expect.any(String) }),
			}),
		);
		expect(warn).not.toHaveBeenCalledWith(
			expect.objectContaining({
				event: "summarize_tedi_selection_priors_read_failed",
			}),
		);
		expect(JSON.stringify(readDiagnostics)).not.toMatch(
			/provider failed|D1_ERROR|private transcript|token|org-1|home:a/,
		);
		expect(ctx.history).toEqual([]);
	});
});

it("renders only revalidated artifact revisions", () => {
	const prompt = renderHomeContextPrompt({
		tedis: [],
		apps: [],
		workflows: [],
		conversationCapabilities: [],
		conversationArtifactPins: (["active", "stale"] as const).map((state) => ({
			id: `pin-${state}`,
			artifactId: `artifact-${state}`,
			replayName: `${state}_report`,
			revision: { algorithm: "sha256", digest: state[0]!.repeat(64) },
			artifact: { name: state, kind: "file", mimeType: null, uri: "r2://b" },
			state,
			whyPresent: {
				type: "user",
				actorId: "operator-1",
				attachedAt: "2026-09-03T00:00:00.000Z",
			},
		})),
		workItems: [],
		facts: [],
		rationale: [],
		speaker: null,
		history: [],
	});
	expect(prompt).toContain("active_report");
	expect(prompt).toContain("a".repeat(64));
	expect(prompt).not.toContain("stale_report");
});

it("reserves enough chars for the real route-planner SYSTEM_PROMPT", () => {
	expect(SYSTEM_PROMPT.length).toBeLessThanOrEqual(SYSTEM_PROMPT_RESERVE_CHARS);
});

function factList(count: number, label: string, extra = {}) {
	return Array.from({ length: count }, (_, i) =>
		makeFact({ id: `${label}-${i}`, content: `${label} ${i}`, ...extra }),
	);
}

function makeFact(overrides: {
	id: string;
	content: string;
	confidence?: number;
	priority?: "core" | "active" | "background";
}): MemoryFact {
	return {
		organizationId: ORG_ID,
		tediId: null,
		factType: "observation",
		confidence: 0.8,
		validFrom: null,
		validTo: null,
		status: "active",
		priority: "active",
		visibility: "org",
		archivedAt: null,
		createdAt: "2026-06-01T00:00:00Z",
		updatedAt: "2026-06-01T00:00:00Z",
		...overrides,
	} as MemoryFact;
}

async function createFactsDb(opts: {
	topFacts?: MemoryFact[];
	factsById?: MemoryFact[];
}): Promise<DbClient> {
	const fixture = await contextFixture((query) => {
		if (/^select/i.test(query) && query.includes('"kernel_runtime_events"'))
			throw new Error("kernelRuntimeEvents not available in facts test");
	});
	// Explicit rank keys keep source order independent of SQLite's tie-breaking index.
	const topFacts = (opts.topFacts ?? []).map((fact, index) => ({
		...fact,
		lastAccessedAt: new Date(Date.UTC(2026, 5, 1) - index).toISOString(),
	}));
	const topIds = new Set(topFacts.map((fact) => fact.id));
	await fixture.seed(tedis, [
		{
			id: "tedi-other",
			organizationId: ORG_ID,
			name: "tedi-other",
			slug: "tedi-other",
		},
	]);
	await fixture.seed(memoryFacts, [
		...topFacts,
		...(opts.factsById ?? [])
			.filter((fact) => !topIds.has(fact.id))
			.map((fact) => ({ ...fact, priority: "background" })),
	]);
	return fixture.db;
}

it("ranks canonical memory against this turn's message, ahead of the static top facts", async () => {
	const houseRules = factList(16, "house rule", {
		confidence: 0.95,
		priority: "core",
	});
	const asked = makeFact({
		id: "33333333-3333-4333-8333-333333333333",
		content: "Purchase order PO-4471 ships from the Leipzig warehouse.",
		confidence: 0.6,
		priority: "background",
	});
	const context = await assemble(
		{ operatorMessage: "Where is PO-4471 shipping from?" },
		await createFactsDb({ topFacts: houseRules, factsById: [asked] }),
	);
	expect(context.facts[0]?.text).toBe(asked.content);
});

it("deduplicates completed runs in replay without dropping user turns or legacy replies", () => {
	const entries = [
		{ role: "user", content: "question", ts: 1, runId: "run-a" },
		{ role: "assistant", content: "obsolete A", ts: 2, runId: "run-a" },
		{ role: "assistant", content: "obsolete B", ts: 3, runId: "run-b" },
		{ role: "assistant", content: "legacy reply A", ts: 4 },
		{ role: "assistant", content: "current A", ts: 5, runId: "run-a" },
		{ role: "assistant", content: "legacy reply B", ts: 6 },
		{ role: "assistant", content: "current B", ts: 7, runId: "run-b" },
	] as const;

	expect(dedupeConversationHistory(entries)).toEqual([
		entries[0],
		entries[3],
		entries[4],
		entries[5],
		entries[6],
	]);
});

describe("assembleHomeContext — per-step measured pressure", () => {
	/** Ledger timestamps that stay lexicographically ordered past 60 entries. */
	const stamp = (index: number) =>
		new Date(Date.UTC(2026, 8, 17, 9, 0, index)).toISOString();

	/**
	 * `pairs` operator/home exchanges, each message `chars` long. `usage` is
	 * stamped on the NEWEST assistant step only — exactly where `turn-work.ts`
	 * writes the route planner's `routeUsage`.
	 */
	function steps(
		pairs: number,
		chars: number,
		usage?: { inputTokens: number | null } | null,
	): KernelRuntimeEventRow[] {
		return Array.from({ length: pairs }, (_, i) => [
			messageEvent({
				conversationId: "home:step",
				content: `u${i}:${"q".repeat(chars)}`,
				createdAt: stamp(i * 2),
			}),
			messageEvent({
				conversationId: "home:step",
				kind: "message.completed",
				content: `a${i}:${"r".repeat(chars)}`,
				createdAt: stamp(i * 2 + 1),
				...(i === pairs - 1 && usage !== undefined ? { usage } : {}),
			}),
		]).flat();
	}

	// 12 000-token budget ⇒ 48 000 chars of input, trigger at 40 800. A 10×300
	// transcript is ~6 000 chars, so the char/4 estimator alone clears it easily.
	const budget = { conversationId: "home:step", maxPromptTokens: 12_000 };

	it("keeps all messages verbatim while the transcript fits", async () => {
		const events = steps(30, 600);
		const ctx = await assembleHomeContext(
			await createEventsDb(events),
			ORG_ID,
			{
				conversationId: "home:step",
			},
		);

		expect(ctx.historyCheckpoint).toBeUndefined();
		expect(ctx.history.map((entry) => entry.content)).toEqual(
			events.map((event) => event.payload?.content),
		);
	});

	it("redacts conversation and organization identifiers when history cannot fit", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const context = await assemble(
			{ ...budget, maxPromptTokens: 100 },
			await createEventsDb(steps(8, 400)),
		);
		const diagnostic = warn.mock.calls.find(
			([entry]) => entry?.event === "history_dropped",
		);
		expect(diagnostic).toBeDefined();
		expect(JSON.stringify(diagnostic)).not.toMatch(/home:step|org-1/);
		expect(context.history).toEqual([]);
	});

	it("folds large history below the model window and reuses the new checkpoint", async () => {
		const summarize = vi.fn(async () => "## Goal\nReview the release.");
		const options = {
			conversationId: "home:step",
			summarizeHistory: summarize,
		};
		const first = await assemble(
			options,
			await createEventsDb(steps(28, 1800)),
		);
		expect(first.historyCheckpoint?.source).toBe("model");
		expect(first.history[1]?.role).toBe("user");
		expect(first.history.at(-1)?.content).toBe(`a27:${"r".repeat(1800)}`);

		const db = await createEventsDb(steps(56, 1800));
		const second = await assemble(
			{ ...options, previousHistoryCheckpoint: first.historyCheckpoint },
			db,
		);
		expect(second.historyCheckpoint?.compactedMessages).toBeGreaterThan(56);
		expect(second.history.at(-1)?.content).toMatch(/^a55:/);

		const replay = await assemble(
			{ ...options, previousHistoryCheckpoint: second.historyCheckpoint },
			db,
		);
		expect(replay.history.slice(1)).toEqual(second.history.slice(1));
		expect(summarize).toHaveBeenCalledTimes(2);
	});

	it("compacts when a step's MEASURED prompt plus its results crosses the trigger", async () => {
		// The provider charged 9 900 tokens (39 600 chars) for the last step — far
		// more than the short rows this pass read suggest. Adding this turn's
		// 1 300-char operator message projects 40 900 ≥ the 40 800 trigger.
		const db = await createEventsDb(steps(10, 300, { inputTokens: 9_900 }));
		const summarize = vi.fn(async () => "## Goal\nfold before prompting");

		const ctx = await assemble(
			{
				...budget,
				operatorMessage: "o".repeat(1_300),
				summarizeHistory: summarize,
			},
			db,
		);

		expect(ctx.lastStepPromptTokens).toBe(9_900);
		expect(ctx.stepPressure?.action).toBe("compact");
		expect(ctx.stepPressure?.reason).toBe("over_trigger");
		expect(summarize).toHaveBeenCalledTimes(1);
		expect(ctx.historyCheckpoint).toBeDefined();
		expect(ctx.history[0]?.content).toContain("[conversation checkpoint]");
		expect(ctx.history[0]?.content).toContain("fold before prompting");
		// History was folded, never erased.
		expect(ctx.history.length).toBeGreaterThan(1);
		expect(ctx.history.length).toBeLessThan(20);
	});

	it.each([null, undefined])(
		"remeasures when ledger prompt usage is %s",
		async (usage) => {
			const ledger = usage === undefined ? undefined : { inputTokens: usage };
			const ctx = await assemble(
				{ ...budget, operatorMessage: "o".repeat(1_300) },
				await createEventsDb(steps(10, 300, ledger)),
			);

			expect(ctx.lastStepPromptTokens).toBeNull();
			expect(ctx.stepPressure?.action).toBe("remeasure");
			expect(ctx.historyCheckpoint).toBeUndefined();
		},
	);

	it("counts the chars the CALLER will append after assembly returns", async () => {
		// `runKernel` hydrates attachment bodies INTO the replay after assembly
		// measured it. Declaring them keeps the trigger measuring the whole
		// request instead of the part assembly happens to own.
		const db = await createEventsDb(steps(10, 300));

		const withoutHydration = await assemble(budget, db);
		expect(withoutHydration.historyCheckpoint).toBeUndefined();

		const withHydration = await assemble(
			{ ...budget, extraPromptChars: 35_000 },
			db,
		);
		expect(withHydration.historyCheckpoint).toBeDefined();
		expect(withHydration.promptCharsEstimate).toBeGreaterThan(35_000);
	});

	it("forceCompaction folds a prompt the estimator alone would have cleared", async () => {
		const db = await createEventsDb(steps(10, 300));

		const ctx = await assemble({ ...budget, forceCompaction: true }, db);

		expect(ctx.historyCheckpoint).toBeDefined();
		expect(ctx.history[0]?.content).toContain("[conversation checkpoint]");
		// The tail still opens on an operator turn — the boundary never splits a pair.
		expect(ctx.history[1]?.role).toBe("user");
	});

	it("an explicit measuredPromptTokens override beats the ledger read", async () => {
		const db = await createEventsDb(steps(10, 300, { inputTokens: 100 }));

		const ctx = await assemble(
			{
				...budget,
				measuredPromptTokens: 9_900,
				operatorMessage: "o".repeat(1_300),
			},
			db,
		);

		expect(ctx.lastStepPromptTokens).toBe(9_900);
		expect(ctx.historyCheckpoint).toBeDefined();
	});
});

function skillRow(overrides: Record<string, unknown> = {}) {
	return {
		id: "skill-deploy",
		organizationId: ORG_ID,
		title: "Deploy runbook",
		slug: "deploy-runbook",
		summary: "How a surface ships",
		content: "1. read the ledger\n2. run the deploy script",
		tediId: null,
		visibility: "org",
		lifecycleState: "proven",
		successCount: 3,
		failureCount: 0,
		...overrides,
	} as unknown as Awaited<ReturnType<typeof skillLookups.getSkillEntryBySlug>>;
}

describe("assembleHomeContext — operator skill references", () => {
	it("resolves a referenced slug and carries its procedure into the prompt", async () => {
		const read = vi
			.spyOn(skillLookups, "getSkillEntryBySlug")
			.mockResolvedValue(skillRow());
		const ctx = await assemble({
			operatorMessage: "/skill deploy-runbook\n\nship the widget",
		});
		expect(read.mock.lastCall?.slice(1)).toEqual([ORG_ID, "deploy-runbook"]);
		expect(ctx.referencedSkills?.matches.map((m) => m.skill.slug)).toEqual([
			"deploy-runbook",
		]);
		expect(renderHomeContextPrompt(ctx)).toContain("run the deploy script");
	});

	it.each([
		["private", skillRow({ tediId: "tedi-cto", visibility: "private" })],
		["archived", skillRow({ lifecycleState: "archived" })],
		["unreadable", new Error("D1_ERROR: simulated")],
	])(
		"keeps %s skills unresolved and out of the prompt",
		async (_reason, result) => {
			const read = vi.spyOn(skillLookups, "getSkillEntryBySlug");
			if (result instanceof Error) read.mockRejectedValue(result);
			else read.mockResolvedValue(result);
			const ctx = await assemble({
				operatorMessage: "/skill deploy-runbook\n\nship it",
			});
			expect(ctx.referencedSkills?.matches).toEqual([]);
			expect(ctx.referencedSkills?.unresolved).toEqual(["deploy-runbook"]);
			expect(renderHomeContextPrompt(ctx)).not.toContain(
				"run the deploy script",
			);
		},
	);
});

it("passes a resolvable reference and names an unresolvable one", async () => {
	const read = vi
		.spyOn(skillLookups, "getSkillEntryBySlug")
		.mockImplementation(async (_db, _org, slug) =>
			slug === "deploy-runbook" ? skillRow() : undefined,
		);
	expect(
		await unresolvedSkillReferences(
			await createEventsDb([]),
			ORG_ID,
			"/skill deploy-runbook\n/skill ghost\n\nship it",
		),
	).toEqual(["ghost"]);
});

describe("optional context judgments", () => {
	const workflows = Array.from({ length: 25 }, (_, i) => ({
		slug: `workflow-${i}`,
		title: `Task ${i}`,
	}));
	it("passes only org-loaded workflows and applies a valid permutation before the cap", async () => {
		const read = vi
			.spyOn(workflowQueries, "listKernelWorkflowCatalog")
			.mockResolvedValue(workflows);
		const ranker = vi.fn(async () => workflows.map((w) => w.slug).reverse());
		const context = await assemble({
			operatorMessage: "Handle issue",
			candidateRanker: ranker,
			rankingBudgetMs: 3_000,
		});
		expect(read.mock.lastCall?.[1]).toBe(ORG_ID);
		expect(ranker).toHaveBeenCalledWith({
			kind: "workflow",
			query: "Handle issue",
			candidates: workflows.map((w) => ({
				id: w.slug,
				description: `${w.slug} ${w.title}`,
			})),
		});
		expect(context.workflows.map((x) => x.slug)).toEqual(
			workflows
				.map((w) => w.slug)
				.reverse()
				.slice(0, 24),
		);
	});
	it("ranks facts and prior outcomes as one set and applies a valid order to both", async () => {
		const topFacts = factList(20, "governed fact");
		const records = Array.from({ length: 10 }, (_, i) => ({
			action: `prior action ${i}`,
			outcome: `prior result ${i}`,
			category: "work",
		}));
		vi.spyOn(rationaleQueries, "listRationaleRecords").mockResolvedValue({
			data: records,
			total: records.length,
		} as never);
		const ranker = vi.fn(async (input: Parameters<ContextCandidateRanker>[0]) =>
			input.candidates.map((candidate) => candidate.id).reverse(),
		);
		const context = await assemble(
			{
				operatorMessage: "What happened with this work?",
				candidateRanker: ranker,
				rankingBudgetMs: 3_000,
			},
			await createFactsDb({ topFacts }),
		);
		expect(ranker).toHaveBeenCalledOnce();
		expect(ranker).toHaveBeenCalledWith({
			kind: "memory",
			query: "What happened with this work?",
			candidates: expect.arrayContaining([
				expect.objectContaining({ id: `fact:${topFacts[0]!.id}` }),
				expect.objectContaining({ id: "outcome:0" }),
			]),
		});
		expect(context.facts[0]?.text).toBe("governed fact 19");
		expect(context.rationale[0]?.action).toBe("prior action 9");
	});
	it("withholds private and blocked facts before judging and keeps source order on invalid judgment", async () => {
		// Every fact matches the message equally; recall breaks that tie by id.
		const visible = factList(15, "visible fact").map((fact, index) => ({
			...fact,
			id: `visible-fact-${String(index).padStart(2, "0")}`,
		}));
		const privateFact = {
			...makeFact({ id: "private", content: "private tedi memory" }),
			visibility: "private" as const,
			tediId: "tedi-other",
		};
		const blockedFact = {
			...makeFact({ id: "blocked", content: "blocked memory" }),
			usePolicy: "do_not_inject_automatically" as const,
		};
		const ranker = vi.fn(
			async (input: Parameters<ContextCandidateRanker>[0]) => [
				"foreign",
				...input.candidates.slice(1).map((candidate) => candidate.id),
			],
		);
		const context = await assemble(
			{
				operatorMessage: "Which fact applies?",
				candidateRanker: ranker,
				rankingBudgetMs: 3_000,
			},
			await createFactsDb({ topFacts: [privateFact, blockedFact, ...visible] }),
		);
		expect(ranker).toHaveBeenCalledOnce();
		const sent = ranker.mock.calls[0]![0].candidates;
		expect(sent).toHaveLength(15);
		expect(JSON.stringify(sent)).not.toContain("private tedi memory");
		expect(JSON.stringify(sent)).not.toContain("blocked memory");
		expect(context.facts.map((fact) => fact.text)).toEqual(
			visible.map((fact) => fact.content),
		);
	});
	it("caps a larger requested budget at 3 s and logs the budget used", async () => {
		vi.useFakeTimers();
		try {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const ranking = rankHomeContextCandidates(
				workflows,
				[],
				[],
				[],
				"Handle issue",
				{
					rankingBudgetMs: 60_000,
					candidateRanker: () => new Promise<string[]>(() => {}),
				} as never,
			);
			await vi.advanceTimersByTimeAsync(3_000);
			const result = await ranking;
			expect(result.rankingTimedOut).toBe(true);
			expect(result.rankedWorkflows.map((w) => w.slug)).toEqual(
				workflows.slice(0, 24).map((w) => w.slug),
			);
			expect(warn).toHaveBeenCalledWith(
				expect.objectContaining({
					event: "ranking_budget_exceeded",
					budgetMs: 3_000,
				}),
			);
		} finally {
			vi.useRealTimers();
		}
	});
});

it("removes the CLI terminal block from a replayed message and keeps the words", () => {
	expect(
		stripLocalTerminalContext(
			"Fix it\n\nLocal terminal context:\n- cwd: /a\n- gitRoot: /a\n- origin: https://x\n- head: abc\n- gitStatus:\n  ## main\n   M file.ts",
		),
	).toBe("Fix it");
});

describe("member personal recall context", () => {
	it("includes Today, open requests and only recent authorized conversation titles", async () => {
		vi.spyOn(memberQueries, "getMemberByUserId").mockResolvedValue({
			status: "active",
			name: "Alex",
			role: "member",
			userId: "alex",
		} as never);
		vi.spyOn(tediQueries, "getTedisByOrganization").mockResolvedValue(
			[
				["foreign", "personal", "other"],
				["organization", "organization", undefined],
				["own", "personal", "alex"],
			].map(([id, scope, ownerUserId]) => ({
				id,
				slug: id,
				name: id,
				scope,
				ownerUserId,
				organizationId: ORG_ID,
			})) as never,
		);
		const today = vi
			.spyOn(todayQueries, "readSavedToday")
			.mockResolvedValue("Saved: send the draft on Friday");
		const requests = vi
			.spyOn(openRequestQueries, "readOpenWorkRequests")
			.mockResolvedValue([
				{
					requestId: "request",
					version: 1,
					kind: "question",
					subject: "Draft follow-up",
					workItemTitle: "Review",
				},
			]);
		vi.spyOn(entityQueries, "listRecentPeopleFacts").mockResolvedValue([]);
		const now = Date.parse("2026-10-25T12:00:00Z");
		vi.spyOn(
			conversationIndexQueries,
			"selectKernelConversationIndexPage",
		).mockResolvedValue(
			[
				["allowed", "2026-10-24"],
				["private-other", "2026-10-24"],
				["old", "2026-10-01"],
			].map(([conversationId, day]) => ({
				conversationId,
				title: `${conversationId} meeting`,
				lastMessageAt: `${day}T12:00:00Z`,
			})) as never,
		);
		const acl = vi
			.spyOn(conversationAccessQueries, "resolveKernelConversationAccess")
			.mockImplementation(async (_db, input) => ({
				allowed: input.conversationId === "allowed",
				access: "read",
				policy: "grant",
			}));
		const result = await assemble({
			descopeUserId: "alex",
			operatorMessage: "What did I commit to this week?",
			now: () => now,
			rankingBudgetMs: 0,
			readPersonalCalendar: async () => "2026-10-24: met Ada",
		});
		// Another member's personal tedi is never listed.
		expect(result.tedis.map((tedi) => tedi.id).sort()).toEqual([
			"organization",
			"own",
		]);
		expect(renderHomeTurnContext(result)).toContain("2026-10-24: met Ada");
		expect(result.savedToday).toContain("Friday");
		expect(result.openWorkRequests?.[0]?.requestId).toBe("request");
		expect(result.recentConversations?.map((row) => row.id)).toEqual([
			"allowed",
		]);
		expect(today).toHaveBeenCalledWith(expect.anything(), ORG_ID, "alex");
		expect(requests).toHaveBeenCalledWith(expect.anything(), {
			organizationId: ORG_ID,
			descopeUserId: "alex",
		});
		expect(acl).toHaveBeenCalledTimes(2);
	});
	it.each(["Explain D1 batches", "Who did Morgan meet in the last two days?"])(
		"does not load Alex's personal recall sources for %j",
		async (operatorMessage) => {
			vi.spyOn(memberQueries, "getMemberByUserId").mockResolvedValue({
				status: "active",
				name: "Alex",
			} as never);
			const calendar = vi.fn(async () => "calendar");
			const reads = [
				vi.spyOn(todayQueries, "readSavedToday"),
				vi.spyOn(openRequestQueries, "readOpenWorkRequests"),
				vi.spyOn(entityQueries, "listRecentPeopleFacts"),
				vi.spyOn(conversationIndexQueries, "selectKernelConversationIndexPage"),
				calendar,
			];
			await assemble({
				descopeUserId: "alex",
				operatorMessage,
				readPersonalCalendar: calendar,
			});
			for (const read of reads) expect(read).not.toHaveBeenCalled();
		},
	);
});
