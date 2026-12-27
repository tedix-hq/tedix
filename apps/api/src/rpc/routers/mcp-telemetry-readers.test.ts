import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { createRouterClient } from "@orpc/server";
import {
	configureLogStore,
	createLogPartitionClient,
} from "@tedix/db/log-stores";
import { postgresClientView } from "@tedix/db/core-store/client";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { auditMetadataRefs } from "@tedix/db/schema/audit-metadata-refs";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { expect, it, vi } from "vite-plus/test";
import { readRecentMcpTelemetry } from "../../services/mcp-telemetry-archive";
import { hashTelemetryActor } from "../../services/mcp-telemetry-queue";
import type { BaseContext } from "../orpc";
import { createApiPostgresFixture } from "./__tests__/api-postgres";
import { analyticsContractRouter } from "./analytics";
import { auditContractRouter } from "./audit";

it("reads recent Logpush and historical D1 telemetry through the org-scoped readers", async () => {
	const { db } = await createApiPostgresFixture();
	const now = new Date("2026-12-01T00:12:00Z");
	const clock = vi.spyOn(Date, "now").mockReturnValue(now.getTime());
	const logs = new DatabaseSync(":memory:");
	try {
		logs.exec(schemaDdl(auditEvents, auditMetadataRefs));
		const logsBinding = createD1Facade(logs);
		const org = "org-example";
		const other = "org-other";
		const actorId = "service-example";
		const action = "mcp.tool.execute";
		const resourceType = "mcp_tool";
		const traceId = "trace-example";
		const executionId = "5eed0020-0000-4000-8000-000000000020";
		const archived = {
			event: "mcp.telemetry",
			id: "recent",
			organizationId: org,
			actorHash: await hashTelemetryActor(org, actorId),
			actorType: "service",
			action,
			resourceType,
			toolName: "recent",
			occurredAt: "2026-12-01T00:00:00Z",
			traceId,
			executionId,
			toolArgument: "exclude this value",
		};
		const gzip = gzipSync(
			JSON.stringify({
				ScriptName: "tedix-api",
				Logs: [
					archived,
					archived,
					{ ...archived, id: "foreign-recent", organizationId: other },
				].map((event) => ({ Message: [JSON.stringify(event)] })),
			}) + "\n",
		);
		const prefix = "workers-trace/20261201/";
		const key = prefix + "20261130T235958Z_20261201T000004Z_example.log.gz";
		const list = vi.fn(async (options?: R2ListOptions): Promise<R2Objects> => ({
			objects:
				options?.prefix === prefix
					? [{ key, size: gzip.length } as R2Object]
					: [],
			truncated: false,
			delimitedPrefixes: [],
		}));
		const get = vi.fn(async (objectKey: string) =>
			objectKey === key ? { body: new Response(gzip).body } : null,
		);
		for (const [id, organizationId] of [
			["older", org],
			["foreign-older", other],
		] as const) {
			await insertAuditEvent(
				createLogPartitionClient(logsBinding) as typeof db,
				{
					id,
					organizationId,
					actorId,
					actorType: "service",
					action,
					resourceType,
					resourceId: id,
					occurredAt: new Date("2026-11-15T12:00:00Z"),
					metadata: { traceId, executionId },
				},
			);
		}
		configureLogStore(db, { LOGS_DB: logsBinding }, [], postgresClientView(db));
		const context = {
			authType: "user",
			db,
			env: { ENVIRONMENT: "test", MCP_TELEMETRY_ARCHIVE: { list, get } },
			headers: new Headers(),
			organizationId: org,
			url: new URL("https://api.example.test/rpc"),
			user: {
				sub: "user-example",
				permissions: ["analytics:read"],
				roles: [],
			},
		} as unknown as BaseContext;
		const audit = createRouterClient(auditContractRouter, { context });
		const analytics = createRouterClient(analyticsContractRouter, { context });
		const first = await audit.search({ action, actorId, limit: 1 });
		expect(first.data.map((event) => event.id)).toEqual(["recent"]);
		expect(first.data[0]?.actorId).toBe(`hash:${archived.actorHash}`);
		expect(first.data[0]?.metadata).not.toHaveProperty("toolArgument");
		expect(first.pagination).toMatchObject({ total: null, hasMore: true });
		expect(
			(
				await audit.search({
					action,
					actorId,
					cursor: first.pagination.nextCursor!,
				})
			).data.map((event) => event.id),
		).toEqual(["older"]);
		expect(
			(await audit.search({ action, offset: 1 })).data.map((event) => event.id),
		).toEqual(["older"]);
		expect(
			(await analytics.getTraceActivity({ traceId })).events.map(
				(event) => event.toolName,
			),
		).toEqual(["older", "recent"]);
		expect(
			(await analytics.getExecutionDrilldown({ executionId })).toolCalls.map(
				(event) => event.toolName,
			),
		).toEqual(["older", "recent"]);
		// Neither lookup reads the log archive, so an empty answer names its end.
		const newest = new Date("2026-11-25T23:59:59Z");
		configureLogStore(db, { LOGS_DB: logsBinding }, [
			{
				listPartitions: async () => [],
				receipt: async () => null,
				readPage: async <T>({ ownerId }: { ownerId: string }) => ({
					rows: (ownerId === org ? [{ timestamp: newest }] : []) as T[],
					hasMore: false,
				}),
			},
		]);
		const searchedSince = newest.toISOString();
		expect(
			await analytics.getTraceActivity({ traceId: "trace-gone" }),
		).toMatchObject({ events: [], searchedSince });
		expect(
			await analytics.getExecutionDrilldown({
				executionId: "00000000-0000-4000-8000-000000000000",
			}),
		).toMatchObject({ execution: null, searchedSince });
		expect(
			(await analytics.getTraceActivity({ traceId })).searchedSince,
		).toBeNull();
		expect(list).toHaveBeenCalledWith({
			prefix,
			startAfter: prefix + "20261130T235200Z",
		});
	} finally {
		clock.mockRestore();
		logs.close();
	}
});

it("bounds archive listing and object budgets by the requested end date", async () => {
	const endDate = "2026-11-30T23:54:00Z";
	const clock = vi
		.spyOn(Date, "now")
		.mockReturnValue(Date.parse("2026-12-01T00:02:00Z"));
	const prefix = "workers-trace/20261130/";
	const overlapKey =
		prefix + "20261130T235900Z_20261130T235901Z_overlap.log.gz";
	const lateKey = prefix + "20261130T235901Z_20261130T235902Z_late.log.gz";
	const gzip = gzipSync("");
	const list = vi.fn(async (): Promise<R2Objects> => ({
		objects: [
			{ key: overlapKey, size: gzip.length } as R2Object,
			{ key: lateKey, size: 17 * 1024 * 1024 } as R2Object,
		],
		truncated: false,
		delimitedPrefixes: [],
	}));
	const get = vi.fn(async () => ({ body: new Response(gzip).body }));
	const env = {
		MCP_TELEMETRY_ARCHIVE: { list, get },
	} as unknown as CloudflareEnv;
	try {
		await readRecentMcpTelemetry(env, {
			organizationId: "org-example",
			endDate,
		});
		expect(list.mock.calls).toEqual([
			[{ prefix, startAfter: prefix + "20261130T234200Z" }],
		]);
		expect(get.mock.calls).toEqual([[overlapKey]]);
	} finally {
		clock.mockRestore();
	}
});
