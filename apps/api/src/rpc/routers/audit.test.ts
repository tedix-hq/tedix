import { decodeAuditCursor } from "@tedix/api-contract/schemas/audit-cursor";
import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import {
	AUDIT_READ_PERMISSION,
	AUDIT_READ_SCOPE,
	auditContractRouter,
} from "./audit";

const mocks = vi.hoisted(() => ({
	getAuditEventsByResource: vi.fn(),
	insertAuditEvent: vi.fn(),
	searchAuditEvents: vi.fn(),
}));

vi.mock("@tedix/db/queries/audit", () => ({
	getAuditEventsByResource: mocks.getAuditEventsByResource,
	insertAuditEvent: mocks.insertAuditEvent,
	searchAuditEvents: mocks.searchAuditEvents,
}));

const ORG_ID = "org-1";

function createContext(permissions: string[]): BaseContext {
	return {
		authType: "user",
		db: {} as BaseContext["db"],
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORG_ID,
		rateLimiter: {
			limit: vi.fn(async () => ({ success: true })),
		} as unknown as RateLimit,
		url: new URL("https://api.tedix.test/rpc/audit"),
		user: {
			aud: "test",
			exp: 2,
			iat: 1,
			iss: "https://auth.tedix.test",
			sub: "user-1",
			dct: "tenant-1",
			permissions,
			roles: [],
		},
	};
}

function createClient(context: BaseContext) {
	return createRouterClient(auditContractRouter, { context });
}

describe("audit router permissions", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.searchAuditEvents.mockResolvedValue({ data: [], total: 0 });
	});

	it("maps audit reads to observability read access", () => {
		expect(AUDIT_READ_PERMISSION).toBe("analytics:read");
		expect(AUDIT_READ_SCOPE).toBe("analytics:read");
	});

	it("allows audit search for users with analytics read access", async () => {
		const client = createClient(createContext(["analytics:read"]));

		const result = await client.search({ action: "mcp.code.execute" });

		expect(result).toEqual({
			data: [],
			pagination: {
				hasMore: false,
				nextCursor: null,
				limit: 50,
				offset: 0,
				total: 0,
			},
		});
		expect(mocks.searchAuditEvents).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				action: "mcp.code.execute",
				limit: 51,
				offset: 0,
				organizationId: ORG_ID,
			}),
		);
	});

	it("does not treat billing read as audit read access", async () => {
		const client = createClient(createContext(["billing:read"]));

		await expect(client.search({ action: "mcp.code.execute" })).rejects.toThrow(
			"Required: analytics:read",
		);
		expect(mocks.searchAuditEvents).not.toHaveBeenCalled();
	});
});

it("returns a continuation cursor from the last visible row and ignores offset with a cursor", async () => {
	const client = createClient(createContext(["analytics:read"]));
	const row = {
		id: "event-b",
		organizationId: ORG_ID,
		actorId: "user-1",
		actorType: "user",
		action: "organization.secret.set",
		resourceType: "organization_secret",
		resourceId: "secret-a",
		metadata: null,
		ipAddress: null,
		userAgent: null,
		timestamp: new Date("2026-11-01T00:00:00Z"),
	};
	mocks.searchAuditEvents.mockResolvedValue({
		data: [row, { ...row, id: "event-a" }],
		total: 2,
	});
	const first = await client.search({ limit: 1 });
	expect(first.data.map((event) => event.id)).toEqual(["event-b"]);
	expect(first.pagination.hasMore).toBe(true);
	const cursor = first.pagination.nextCursor!;
	expect(decodeAuditCursor(cursor)).toEqual({
		timestamp: row.timestamp.toISOString(),
		id: "event-b",
	});
	await client.search({ limit: 1, cursor, offset: 999 });
	expect(mocks.searchAuditEvents).toHaveBeenLastCalledWith(
		expect.anything(),
		expect.objectContaining({
			limit: 2,
			offset: 0,
			cursor: { timestamp: row.timestamp.toISOString(), id: "event-b" },
			organizationId: ORG_ID,
		}),
	);
	await expect(client.search({ cursor: "invalid" })).rejects.toMatchObject({
		code: "BAD_REQUEST",
	});
});

describe("MCP audit batch", () => {
	const input = {
		organizationId: "00000000-0000-4000-8000-000000000001",
		events: [
			{
				actorId: "caller",
				actorType: "user" as const,
				action: "mcp.tool.execute",
				resourceType: "mcp_tool",
				occurredAt: "2026-11-23T15:00:00.000Z",
				metadata: { appId: "example" },
			},
		],
	};
	it("rejects direct HTTP and accepts bounded service-binding telemetry", async () => {
		const context = createContext([]);
		await expect(
			createClient(context).createTelemetryBatch(input),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		context.headers.set("X-Service-Binding", "true");
		await createClient(context).createTelemetryBatch(input);
		expect(mocks.insertAuditEvent).not.toHaveBeenCalled();
		await expect(
			createClient(context).createTelemetryBatch({
				...input,
				events: [{ ...input.events[0], action: "mcp.access.denied" }],
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			createClient(context).createTelemetryBatch({
				...input,
				events: Array(101).fill(input.events[0]),
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("emits telemetry without the queue binding or an audit-store write", async () => {
		const sendBatch = vi.fn().mockResolvedValue({});
		const context = createContext([]);
		context.headers.set("X-Service-Binding", "true");
		context.env = {
			...context.env,
			AUTOMATION_EVENTS: { sendBatch },
		} as CloudflareEnv;

		await createClient(context).createTelemetryBatch(input);
		expect(sendBatch).not.toHaveBeenCalled();
		expect(mocks.insertAuditEvent).not.toHaveBeenCalled();
	});

	it("logs one mcp.telemetry line per event with a hashed actor and only allowlisted metadata", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			const context = createContext([]);
			context.headers.set("X-Service-Binding", "true");
			await createClient(context).createTelemetryBatch({
				organizationId: input.organizationId,
				events: [
					{
						actorId: "private-actor-id",
						actorType: "user",
						action: "mcp.tool.error",
						resourceType: "mcp_tool",
						resourceId: "search_docs",
						occurredAt: "2026-11-23T15:00:00.000Z",
						metadata: {
							appId: "app-1",
							durationMs: 12,
							errorCode: "TIMEOUT",
							traceId: "trace-1",
							executionId: "exec-1",
							status: "error",
							subjectUserId: "private-actor-id",
							arguments: { query: "never-log-me" },
							result: "never-log-me",
							sessionId: "never-log-me",
							bodyKeys: ["never-log-me"],
						},
					},
				],
			});
			const raw = log.mock.calls.map((call) => String(call[0]));
			const lines = raw
				.map((line) => JSON.parse(line) as Record<string, unknown>)
				.filter((line) => line.event === "mcp.telemetry");
			const digest = new Uint8Array(
				await crypto.subtle.digest(
					"SHA-256",
					new TextEncoder().encode(`${input.organizationId}:private-actor-id`),
				),
			);
			const actorHash = Array.from(digest.subarray(0, 8), (byte) =>
				byte.toString(16).padStart(2, "0"),
			).join("");
			expect(lines).toEqual([
				{
					event: "mcp.telemetry",
					id: expect.any(String),
					organizationId: input.organizationId,
					occurredAt: "2026-11-23T15:00:00.000Z",
					actorHash,
					actorType: "user",
					action: "mcp.tool.error",
					resourceType: "mcp_tool",
					toolName: "search_docs",
					appId: "app-1",
					durationMs: 12,
					errorCode: "TIMEOUT",
					traceId: "trace-1",
					executionId: "exec-1",
					status: "error",
				},
			]);
			expect(actorHash).toMatch(/^[0-9a-f]{16}$/);
			expect(raw.join("\n")).not.toContain("private-actor-id");
			expect(raw.join("\n")).not.toContain("never-log-me");
			expect(mocks.insertAuditEvent).not.toHaveBeenCalled();
		} finally {
			log.mockRestore();
		}
	});

	it("emits the archive line for single-event telemetry and keeps other actions on the audit store", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			const context = createContext([]);
			context.headers.set("X-Service-Binding", "true");
			const client = createClient(context);
			await client.createEvent({
				organizationId: input.organizationId,
				actorId: "private-actor-id",
				actorType: "user",
				action: "mcp.tool.execute",
				resourceType: "mcp_tool",
				resourceId: "tool-a",
				metadata: { appId: "app-1", arguments: "never-log-me" },
			});
			expect(mocks.insertAuditEvent).not.toHaveBeenCalled();
			const lines = log.mock.calls
				.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>)
				.filter((line) => line.event === "mcp.telemetry");
			expect(lines).toHaveLength(1);
			expect(lines[0]).toMatchObject({
				organizationId: input.organizationId,
				action: "mcp.tool.execute",
				resourceType: "mcp_tool",
				toolName: "tool-a",
				appId: "app-1",
			});
			expect(JSON.stringify(lines[0])).not.toContain("private-actor-id");
			expect(JSON.stringify(lines[0])).not.toContain("never-log-me");

			await client.createEvent({
				organizationId: input.organizationId,
				actorId: "caller",
				actorType: "user",
				action: "mcp.access.denied",
				resourceType: "mcp_tool",
			});
			expect(mocks.insertAuditEvent).toHaveBeenCalledWith(
				context.db,
				expect.objectContaining({ action: "mcp.access.denied" }),
			);
		} finally {
			log.mockRestore();
		}
	});
});
