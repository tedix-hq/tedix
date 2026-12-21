import { coreTable } from "../core-store/client";
import {
	type PostgresTestEngine,
	createMigratedPostgres,
} from "../test/test-postgres";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../client";
import { auditEvents } from "../schema/audit-events";
import { auditMetadataRefs } from "../schema/audit-metadata-refs";
import { listRecentAnalyticsAuditActivity } from "./analytics-audit/activity";
import { getAnalyticsAppFreshness } from "./analytics-audit/freshness";
import {
	buildInsertAuditEventStatement,
	insertAuditEvent,
	type InsertAuditEventParams,
} from "./audit/write";
import { getAuditEventsByResource, searchAuditEvents } from "./audit/search";

const tiedAt = new Date("2026-01-02T12:00:00Z");
const olderAt = new Date("2026-01-01T12:00:00Z");
const newerAt = new Date("2026-01-03T12:00:00Z");
const event = {
	organizationId: "org-first",
	actorId: "actor-first",
	actorType: "user",
	action: "document.updated",
	resourceType: "document",
	resourceId: "document-first",
	occurredAt: tiedAt,
} satisfies InsertAuditEventParams;

let engine: PostgresTestEngine;
let db: DbClient;
let close: (() => Promise<void>) | undefined;
beforeEach(async () => {
	({ db, engine, close } = await createMigratedPostgres());
}, 30_000);
afterEach(async () => {
	await close?.();
});

async function seedHistory() {
	const rows: (Partial<InsertAuditEventParams> & { id: string })[] = [
		{ id: "tie-b" },
		{ id: "tie-d" },
		{ id: "tie-a" },
		{ id: "tie-c" },
		{ id: "z-old", occurredAt: olderAt },
		{ id: "a-new", occurredAt: newerAt },
		{ id: "other-org", organizationId: "org-second" },
		{ id: "other-resource", resourceId: "document-second" },
		{ id: "other-type", resourceType: "folder" },
		{ id: "other-actor", actorId: "actor-second" },
		{ id: "other-action", action: "document.created" },
	];
	for (const row of rows) {
		await insertAuditEvent(db, { ...event, ...row });
	}
}

const filters = {
	organizationId: event.organizationId,
	actorId: event.actorId,
	action: event.action,
	resourceType: event.resourceType,
	resourceId: event.resourceId,
};

describe("audit history ordering", () => {
	it("keeps exact timestamp/ID order across offset pages and inclusive date filters", async () => {
		await seedHistory();
		const pages = [
			["a-new", "tie-d"],
			["tie-c", "tie-b"],
			["tie-a", "z-old"],
			[],
		];
		for (const [index, ids] of pages.entries()) {
			const page = await searchAuditEvents(db, {
				...filters,
				limit: 2,
				offset: index * 2,
			});
			expect(page.data.map((row) => row.id)).toEqual(ids);
			expect(page.total).toBe(6);
		}
		const tied = await searchAuditEvents(db, {
			...filters,
			startDate: tiedAt.toISOString(),
			endDate: tiedAt.toISOString(),
			limit: 2,
			offset: 1,
		});
		expect(tied.data.map((row) => row.id)).toEqual(["tie-c", "tie-b"]);
		expect(tied.total).toBe(4);
	});

	it("uses the same tied order for resource history and its limit", async () => {
		await seedHistory();
		const expected = [
			"a-new",
			"tie-d",
			"tie-c",
			"tie-b",
			"tie-a",
			"other-actor",
			"other-action",
			"z-old",
		];
		for (const limit of [3, 100]) {
			const rows = await getAuditEventsByResource(
				db,
				"org-first",
				"document",
				"document-first",
				limit,
			);
			expect(rows.map((row) => row.id)).toEqual(expected.slice(0, limit));
		}
		expect(
			(
				await getAuditEventsByResource(
					db,
					"org-second",
					"document",
					"document-first",
				)
			).map((row) => row.id),
		).toEqual(["other-org"]);
	});
});

describe("audit evidence insertion", () => {
	it("rejects ordinary duplicate IDs without changing the original evidence", async () => {
		await insertAuditEvent(db, {
			...event,
			id: "duplicate",
			metadata: { original: true },
		});
		const original = await db.select().from(coreTable(db, auditEvents));
		await expect(
			insertAuditEvent(db, { ...event, id: "duplicate", action: "rewritten" }),
		).rejects.toThrow();
		expect(await db.select().from(coreTable(db, auditEvents))).toEqual(
			original,
		);
	});

	it("constructs unexecuted D1 batch statements and ignores redelivery without overwriting", async () => {
		const first = buildInsertAuditEventStatement(db, {
			...event,
			id: "deterministic",
			metadata: { original: true },
			ipAddress: "192.0.2.1",
			userAgent: "fixture",
		});
		const second = buildInsertAuditEventStatement(db, {
			...event,
			id: "second",
		});
		expect(await db.$count(auditEvents)).toBe(0);
		await db.batch([first.statement, second.statement]);
		const original = await searchAuditEvents(db, {
			organizationId: "org-first",
		});
		const redelivery = buildInsertAuditEventStatement(db, {
			...event,
			id: "deterministic",
			ignoreDuplicates: true,
			organizationId: "org-second",
			actorId: "changed",
			actorType: "service",
			action: "changed",
			resourceType: "changed",
			resourceId: "changed",
			metadata: { original: false },
			ipAddress: "192.0.2.2",
			userAgent: "changed",
			occurredAt: newerAt,
		});
		await db.batch([redelivery.statement]);
		expect(
			await searchAuditEvents(db, { organizationId: "org-first" }),
		).toEqual(original);
		expect(await db.$count(auditEvents)).toBe(2);
		expect(
			(await searchAuditEvents(db, { organizationId: "org-second" })).total,
		).toBe(0);
	});
});

describe("compact MCP telemetry metadata", () => {
	const mcp: InsertAuditEventParams = {
		...event,
		action: "mcp.code.execute",
		resourceType: "mcp_tool",
		resourceId: "code",
		metadata: {
			appId: "app_01JCG8Z3F5N4K6M7P8Q9R0STUV",
			clientId: "https://os.tedix.dev/.well-known/oauth-client/opencode.json",
			subjectUserId: "actor-first",
			tediId: "tedi-1",
			agentTediId: "tedi-1",
			delegationMode: "human_to_tedi",
		},
	};
	const storedMetadata = async (id: string) => {
		const {
			rows: [row],
		} = await engine.query<{ metadata: unknown }>(
			"SELECT metadata FROM audit_events WHERE id = $1",
			[id],
		);
		return row?.metadata;
	};

	it("restores historical dictionary refs and repeated-id flags in every reader", async () => {
		await db.insert(coreTable(db, auditMetadataRefs)).values([
			{
				organizationId: "org-first",
				ref: "app-ref",
				kind: "app",
				value: String(mcp.metadata?.appId),
			},
			{
				organizationId: "org-first",
				ref: "client-ref",
				kind: "client",
				value: String(mcp.metadata?.clientId),
			},
		]);
		await db.batch([
			buildInsertAuditEventStatement(db, {
				...mcp,
				id: "mcp",
				metadata: {
					agentTediId: "tedi-1",
					delegationMode: "human_to_tedi",
					subjectIsActor: true,
					tediIsAgent: true,
					_r: { a: "app-ref", c: "client-ref" },
				},
			}).statement,
		]);
		const [searched] = (
			await searchAuditEvents(db, { organizationId: "org-first" })
		).data;
		expect(searched?.metadata).toEqual(mcp.metadata);
		const [byResource] = await getAuditEventsByResource(
			db,
			"org-first",
			"mcp_tool",
			"code",
		);
		expect(byResource?.metadata).toEqual(mcp.metadata);
		const [activity] = await listRecentAnalyticsAuditActivity(db, {
			organizationId: "org-first",
			limit: 5,
		});
		expect(activity?.subjectUserId).toBe("actor-first");
		expect(activity?.agentTediId).toBe("tedi-1");
		expect(activity?.appId).toBe(mcp.metadata?.appId);
		expect(activity?.clientId).toBe(mcp.metadata?.clientId);
		expect(activity?.oauthClientId).toBe(mcp.metadata?.clientId);
		const freshness = await getAnalyticsAppFreshness(db, {
			organizationId: "org-first",
			appId: String(mcp.metadata?.appId),
			windowStartSeconds: 0,
			windowEndSeconds: 2_000_000_000,
		});
		expect(freshness.countsRow?.codeExecutions).toBe(1);
	});

	it("keeps differing ids and every non-MCP row as written", async () => {
		const distinct = {
			appId: "app-1",
			subjectUserId: "someone-else",
			tediId: "tedi-1",
			agentTediId: "tedi-2",
		};
		await insertAuditEvent(db, { ...mcp, id: "distinct", metadata: distinct });
		await insertAuditEvent(db, {
			...mcp,
			id: "approval",
			action: "approval.approved",
		});
		expect(await storedMetadata("distinct")).toMatchObject(distinct);
		expect(await storedMetadata("approval")).toEqual(mcp.metadata);
		const [restored] = (
			await searchAuditEvents(db, {
				organizationId: "org-first",
				resourceType: "mcp_tool",
			})
		).data.filter((row) => row.id === "distinct");
		expect(restored?.metadata).toEqual(distinct);
		const [activity] = await listRecentAnalyticsAuditActivity(db, {
			organizationId: "org-first",
			limit: 5,
		});
		expect(activity?.subjectUserId).toBe("someone-else");
	});
});

describe("audit cursors", () => {
	it("does not repeat or skip tied timestamps when a new event arrives between pages", async () => {
		await seedHistory();
		const options = { ...filters, limit: 2 };
		const first = await searchAuditEvents(db, options);
		expect(first.data.map((row) => row.id)).toEqual(["a-new", "tie-d"]);
		await insertAuditEvent(db, {
			...event,
			id: "late-arrival",
			occurredAt: newerAt,
		});
		const cursor = {
			timestamp: first.data[1]!.timestamp.toISOString(),
			id: first.data[1]!.id,
		};
		const second = await searchAuditEvents(db, { ...options, cursor });
		expect(second.data.map((row) => row.id)).toEqual(["tie-c", "tie-b"]);
		const third = await searchAuditEvents(db, {
			...options,
			cursor: {
				timestamp: second.data[1]!.timestamp.toISOString(),
				id: second.data[1]!.id,
			},
		});
		expect(third.data.map((row) => row.id)).toEqual(["tie-a", "z-old"]);
		expect(second.total).toBe(7);
	});
});
