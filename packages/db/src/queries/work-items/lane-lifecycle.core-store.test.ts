import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { DbQueryClient } from "../../query-client";
import { createDbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedPostgres } from "../../test/test-postgres";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { workAttempts } from "../../schema/work-attempts";
import { workEvents } from "../../schema/work-events";
import { workItems } from "../../schema/work-items";
import { workInteractions } from "../../schema/work-interactions";
import { externalAgentPrincipals } from "../../schema/external-agent-identity";
import { laneRetryBackoff, workAttemptLimitAvailable } from "./attempt-limit";
import {
	notifyStoppedLanes,
	readLaneStates,
	recordStaleLanes,
} from "./lane-lifecycle";

const start = "2026-10-17T12:00:00.000Z";
const stale = "2026-10-17T12:02:30.000Z";
const expiry = "2026-10-17T12:05:00.000Z";

async function laneStateOf(
	db: DbQueryClient,
	orgId: string,
	attemptId: string,
	now: string,
) {
	return (
		(await readLaneStates(db, orgId, [attemptId], now)).get(attemptId) ?? null
	);
}

// The lane sweep's JSON flags, midpoint math and JSON writes run on both stores.
for (const store of ["d1", "postgres"] as const)
	describe(`lane lifecycle ${store}`, () => {
		let db: DbQueryClient;
		let close: (() => unknown) | undefined;
		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = createMigratedSqlite({ foreignKeys: false });
				// Seed the live Attempt directly instead of replaying its admission.
				sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
				db = createDbQueryClient(createD1Facade(sqlite));
			} else {
				const fixture = await createMigratedPostgres();
				// Table shapes only, as on D1: no writer triggers or foreign keys.
				await fixture.engine.exec("SET session_replication_role = replica");
				db = fixture.db as unknown as DbQueryClient;
				close = fixture.close;
			}
			await db.insert(coreTable(db, workItems)).values({
				id: "item",
				orgId: "org-example",
				title: "Improve search",
				disposition: "accepted",
				dispatchState: "ready",
				executorType: "external_agent",
				projectId: "project",
				maxAttempts: 1,
				admissionSpecRevision: "test",
				createdAt: start,
			});
			await db.insert(coreTable(db, externalAgentPrincipals)).values({
				id: "agent",
				organizationId: "org-example",
				key: "agent",
				displayName: "Worker",
				credentialBindingType: "owner_user",
				credentialBindingId: "user-example",
				createdByType: "user",
				createdById: "user-example",
			});
			await db.insert(coreTable(db, workAttempts)).values({
				id: "attempt",
				orgId: "org-example",
				workItemId: "item",
				executorType: "external_agent",
				executorId: "agent",
				executorSessionId: "session",
				externalSessionKey: "codex:example",
				attemptNumber: 1,
				startedAt: start,
				heartbeatAt: start,
				expiresAt: expiry,
				metadata: { lane: true, dispatchVersion: 1 },
			});
		});
		afterAll(() => close?.());

		it("records a stale lane once and notifies its next mover", async () => {
			expect(await laneStateOf(db, "org-example", "attempt", start)).toBe(
				"ready",
			);
			expect(await laneStateOf(db, "org-example", "attempt", stale)).toBe(
				"stale",
			);
			expect(await recordStaleLanes(db, "2026-10-17T12:02:29.000Z")).toBe(0);
			expect(await recordStaleLanes(db, stale)).toBe(1);
			expect(await recordStaleLanes(db, stale)).toBe(0);
			const events = coreTable(db, workEvents);
			const [event] = await db
				.select({ payload: events.payload })
				.from(events)
				.where(eq(events.eventType, "lane.stale"));
			expect(event!.payload).toEqual({ heartbeatAt: start });

			expect(await notifyStoppedLanes(db, stale)).toBe(1);
			const interactions = coreTable(db, workInteractions);
			const [card] = await db
				.select({
					targetId: interactions.targetId,
					metadata: interactions.metadata,
				})
				.from(interactions);
			expect(card).toMatchObject({
				targetId: "agent",
				metadata: { laneLifecycle: { state: "stale" } },
			});
			const items = coreTable(db, workItems);
			const [item] = await db
				.select({
					dispatchState: items.dispatchState,
					metadata: items.metadata,
				})
				.from(items);
			expect(item?.dispatchState).toBe("ready");
		});

		it("backs off an elapsed lease without spending the last task retry", async () => {
			const [row] = await db
				.select({
					available: workAttemptLimitAvailable(db).as("available"),
					wait: laneRetryBackoff(db, expiry).as("wait"),
				})
				.from(coreTable(db, workItems));
			expect(Boolean(row?.available)).toBe(true);
			expect(row?.wait).toContain("lease_expired");
		});

		it("records only stale external lanes with leases, oldest heartbeat first", async () => {
			const orgId = "org-example";
			const oldestHeartbeat = "2026-10-17T11:50:00.000Z";
			const lane = {
				orgId,
				executorType: "external_agent" as const,
				executorId: "agent",
				attemptNumber: 1,
				startedAt: oldestHeartbeat,
				heartbeatAt: "2026-10-17T11:55:00.000Z",
				expiresAt: "2026-10-17T12:01:00.000Z",
				metadata: { lane: true },
			};
			const candidates = [
				{ ...lane, id: "tie-b" },
				{ ...lane, id: "oldest", heartbeatAt: oldestHeartbeat },
				{ ...lane, id: "tie-a" },
				{ ...lane, id: "no-lease", expiresAt: null },
				{ ...lane, id: "not-a-lane", metadata: { lane: false } },
				{ ...lane, id: "tedi-lane", executorType: "tedi" as const },
			];
			for (const attempt of candidates) {
				const workItemId = `item-${attempt.id}`;
				await db.insert(coreTable(db, workItems)).values({
					id: workItemId,
					orgId,
					title: attempt.id,
					disposition: "accepted",
					admissionSpecRevision: "test",
					createdAt: oldestHeartbeat,
				});
				await db.insert(coreTable(db, workAttempts)).values({
					...attempt,
					workItemId,
					executorSessionId:
						attempt.executorType === "tedi" ? null : `session-${attempt.id}`,
					externalSessionKey:
						attempt.executorType === "tedi" ? null : `codex:${attempt.id}`,
				});
			}

			expect(await recordStaleLanes(db, start)).toBe(3);
			const events = coreTable(db, workEvents);
			const recorded = await db
				.select({ attemptId: events.attemptId })
				.from(events)
				.where(
					and(eq(events.eventType, "lane.stale"), eq(events.occurredAt, start)),
				)
				.orderBy(events.sequence);
			expect(recorded.map(({ attemptId }) => attemptId)).toEqual([
				"oldest",
				"tie-a",
				"tie-b",
			]);
		});
	});
