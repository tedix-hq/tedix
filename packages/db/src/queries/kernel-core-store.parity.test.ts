import { DatabaseSync } from "node:sqlite";
import { eq, type InferInsertModel } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../client";
import { coreTable, postgresClientView } from "../core-store/client";
import { configureLogStore } from "../log-stores";
import { agentSessionRequests } from "../schema/agent-session-requests";
import { auditEvents } from "../schema/audit-events";
import {
	kernelConversationGrants,
	kernelConversations,
} from "../schema/kernel-conversations";
import { kernelRuntimeEvents } from "../schema/runtime-event-ledgers";
import { kernelRuntimeEvents as coreKernelRuntimeEvents } from "../schema-pg/core";
import { kernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import { kernelWakeQueue } from "../schema/kernel-child-run-coordination";
import { policyPacks } from "../schema/control-plane";
import { kernelRequests } from "../schema/kernel-requests";
import { organizationMembers } from "../schema/organization-members";
import { organizations } from "../schema/organizations";
import { tedis } from "../schema/tedis";
import { workAdmissions } from "../schema/work-factory";
import { workAttempts } from "../schema/work-attempts";
import { workItems } from "../schema/work-items";
import { workstations, workstationLeases } from "../schema/workstations";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedStore } from "../test/migrated-stores";
import {
	listKernelConversationOpeningTurns,
	stampUnstampedKernelConversationOrigins,
} from "./kernel-conversations/origins";
import {
	acknowledgeKernelWake,
	listPendingKernelWakes,
} from "./kernel-do-storage";
import {
	listDispatcherAttemptCaptureOrganizations,
	listUncapturedDispatcherAttempts,
} from "./kernel-requests/dispatcher";
import {
	getHomeKernelRequest,
	projectKernelRequestOnHomeRun,
	publishKernelRequestReport,
} from "./kernel-requests/home";
import {
	listLocalRequestsForKernelCapture,
	publishLocalKernelRequestReport,
} from "./kernel-requests/local";
import {
	getKernelRequest,
	listKernelRequestEvents,
	receiveKernelRequest,
} from "./kernel-requests/requests";
import {
	listDueKernelRequestOrganizations,
	listDueKernelRequestsWithHomeRuns,
	wakeRepositoryKernelRequests,
} from "./kernel-requests/scheduling";
import {
	transitionKernelRequest,
	transitionKernelRequests,
} from "./kernel-requests/transitions";
import { getKernelRuntimeRun } from "./kernel-run-reads";
import {
	recordKernelRunWakeNotification,
	updateKernelRuntimeRunForOrg,
} from "./kernel-run-updates";
import {
	getActiveOrganizationPolicyPack,
	getActivePolicyPackDefinition,
	getOrganizationTedi,
	insertWorkItemCommentIfAbsent,
} from "./kernel-runtime-support";
import {
	listHomeRunAuditReferences,
	listHomeRunWakeReceipts,
	listHomeRunWorkstationReferences,
} from "./kernel-home-run-trace";
import {
	listWithdrawnSteeringMessageIds,
	steeringWithdrawalEventId,
} from "./kernel-runtime-steering";

const now = "2026-11-26T10:00:00.000Z";
const later = "2026-11-27T10:00:00.000Z";
const stamps = { createdAt: now, updatedAt: now };
const snapshot = {
	state: "received" as const,
	workItemId: null,
	attemptId: null,
	briefRevision: 0,
	checks: [],
	acceptanceKey: null,
	observations: [],
	outcome: null,
	delivery: null,
	learning: null,
};
const intake = (id: string) => ({
	id,
	organizationId: "org",
	ownerUserId: "owner",
	sourceKind: "home" as const,
	sourceId: id,
	snapshot,
	nextOwner: "kernel",
	nextAction: "file",
	nextDueAt: now,
	lastEventId: `${id}:1`,
	...stamps,
});
const executor = {
	orgId: "org",
	workItemId: "work",
	executorType: "tedi" as const,
	executorId: "owner",
	expiresAt: later,
};
const attemptBase = { ...executor, startedAt: now, heartbeatAt: now };
const wakeRow = { organizationId: "org", childStatus: "completed" };

for (const store of ["d1", "postgres"] as const) {
	describe(`remaining kernel queries ${store}`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		const put = <T extends SQLiteTable>(
			table: T,
			values: InferInsertModel<T> | InferInsertModel<T>[],
		) => db.insert(coreTable(db, table)).values(values as never);
		beforeAll(async () => {
			({ db, close } = await createMigratedStore(store));
			await put(organizations, [
				{ id: "org", name: "Example", slug: "example" },
				{ id: "other", name: "Other", slug: "other" },
			]);
			await put(tedis, {
				id: "owner",
				organizationId: "org",
				name: "Owner",
				slug: "owner",
			});
			await put(workItems, {
				id: "work",
				orgId: "org",
				title: "Example",
				admissionSpecRevision: "fixture",
				disposition: "accepted",
				createdAt: now,
			});
			await put(workAdmissions, {
				...executor,
				id: "admission",
				workItemVersion: 1,
				admissionSpecRevision: "fixture",
				decision: "admitted",
				decidedAt: now,
				createdAt: now,
			});
			await put(workAttempts, {
				...attemptBase,
				id: "attempt",
				admissionId: "admission",
				attemptNumber: 1,
				runtimeState: "finished",
				outcome: "succeeded",
				finishedAt: now,
				metadata: { dispatchVersion: 1 },
			});
		}, 30_000);
		afterAll(async () => {
			await close?.();
		});

		it("pages pending wakes by timestamp and id and adopts only kernel-owned legacy receipts", async () => {
			const scope = { organizationId: "org", conversationId: "wake-scope" };
			const row = {
				...wakeRow,
				parentConversationId: "wake-scope",
				queuedAt: now,
			};
			const foreign = { ...row, organizationId: "other" };
			await put(kernelWakeQueue, [
				{ ...row, id: "wake-a", childRunId: "child-a" },
				{ ...row, id: "wake-b", childRunId: "child-b" },
				{ ...row, id: "wake-c", childRunId: "child-c", queuedAt: later },
				{ ...foreign, id: "cursor-other-org", childRunId: "child-other" },
			]);
			const list = { organizationId: "org", limit: 10 };
			const page = await listPendingKernelWakes(db, {
				...list,
				after: { queuedAt: now, id: "wake-a" },
			});
			expect(page.map((wake) => wake.id)).toEqual(["wake-b", "wake-c"]);
			const ids = ["wake-b", "cursor-other-org"];
			await acknowledgeKernelWake(db, { ...scope, ids, ackedAt: later });
			const receipt = { ...scope, rowIds: ["wake-a", ...ids] };
			const adopted = await listPendingKernelWakes(db, { ...list, receipt });
			expect(adopted).toMatchObject([{ id: "wake-a" }]);
		});

		it.runIf(store === "postgres")(
			"deduplicates intake and fences CAS/history, including rollback on event collision",
			async () => {
				const row = intake("cas");
				const first = await receiveKernelRequest(db, row);
				const replay = { ...row, id: "replay", lastEventId: "replay:1" };
				expect(await receiveKernelRequest(db, replay)).toEqual(first);
				const transition = {
					...row,
					expectedVersion: 1,
					eventId: "cas:2",
					now,
					snapshot: {
						...snapshot,
						state: "filed" as const,
						workItemId: "work",
					},
				};
				const moved = await transitionKernelRequest(db, transition);
				expect(moved?.version).toBe(2);
				await receiveKernelRequest(db, intake("second"));
				await transitionKernelRequests(db, [
					transition,
					{ ...transition, id: "second", eventId: "second:2" },
				]);
				const events = await listKernelRequestEvents(db, row);
				expect(events.map((r) => r.id)).toEqual(["cas:1", "cas:2"]);
				const stale = { ...transition, expectedVersion: 2 };
				await expect(
					transitionKernelRequest(db, { ...stale, eventId: "second:1" }),
				).rejects.toThrow();
				expect(await getKernelRequest(db, row)).toMatchObject({ version: 2 });
				for (const wrong of [
					{ ...row, organizationId: "other" },
					{ ...row, ownerUserId: "other" },
				]) {
					expect(await getKernelRequest(db, wrong)).toBeUndefined();
					expect(await listKernelRequestEvents(db, wrong)).toEqual([]);
					expect(
						await transitionKernelRequest(db, { ...stale, ...wrong }),
					).toBeUndefined();
				}
			},
		);

		it.runIf(store === "postgres")(
			"keeps the wake recipient and notification through run metadata updates",
			async () => {
				const scope = { id: "wake-reply", organizationId: "org" };
				const pushRecipient = { descopeUserId: "writer", platformWake: true };
				await put(kernelRuntimeRuns, {
					...scope,
					conversationId: "home",
					metadata: { pushRecipient },
				});
				const sent = { channel: "web_push", result: "accepted" } as const;
				const to = { recipientId: "writer", recipientName: "A" };
				const notification = { ...to, ...sent };
				await recordKernelRunWakeNotification(db, { ...scope, notification });
				await updateKernelRuntimeRunForOrg(db, {
					...scope,
					patch: { metadata: { keep: "reconciled" } },
				});
				expect((await getKernelRuntimeRun(db, scope))?.metadata).toEqual({
					keep: "reconciled",
					pushRecipient: { ...pushRecipient, notification },
				});
			},
		);

		it.runIf(store === "postgres")(
			"keeps due ordering and scoped Home/Work joins while projecting only request metadata",
			async () => {
				await put(kernelRuntimeRuns, {
					id: "home-run",
					organizationId: "org",
					conversationId: "home",
					metadata: { keep: "original" },
					runtimeMetadata: { workItemId: "work" },
				});
				const home = (await receiveKernelRequest(db, {
					...intake("home:home-run"),
					sourceId: "home-run",
				}))!;
				await projectKernelRequestOnHomeRun(db, home);
				const due = { organizationId: "org", now, limit: 50 };
				const joined = await listDueKernelRequestsWithHomeRuns(db, due);
				const ids = ["cas", "home:home-run", "second"];
				expect(joined.map((row) => row.request)).toEqual(
					await Promise.all(ids.map((id) => getKernelRequest(db, intake(id)))),
				);
				expect(joined.find((r) => r.request.id === home.id)).toMatchObject({
					homeRun: {
						metadata: {
							keep: "original",
							kernelRequestId: home.id,
							kernelRequestAcceptance: snapshot,
						},
					},
					work: { id: "work" },
					attempt: { id: "attempt", outcome: "succeeded" },
				});
				const missing = { homeRun: null, work: null, attempt: null };
				expect(joined.find((r) => r.request.id === "cas")).toMatchObject(
					missing,
				);
				const homeOf = (org: string) =>
					getHomeKernelRequest(db, org, "home-run");
				expect((await homeOf("org"))?.id).toBe(home.id);
				expect(await homeOf("other")).toBeUndefined();
				expect(await listDueKernelRequestOrganizations(db, now)).toEqual([
					{ organizationId: "org" },
				]);
			},
		);

		it.runIf(store === "postgres")(
			"wakes only matching active repository requests and explicitly selected Work attempts",
			async () => {
				const commitSha = "a".repeat(40);
				const check = { kind: "repository_delivery", surface: "api" } as const;
				for (const [id, organizationId, nextDueAt, targetId] of [
					["wake-match", "org", later, "repo"],
					["wake-closed", "org", null, "repo"],
					["wake-foreign", "other", later, "repo"],
					["wake-miss", "org", later, "else"],
				] as const)
					await put(kernelRequests, {
						...intake(id),
						organizationId,
						nextDueAt,
						snapshot: {
							...snapshot,
							checks: [{ ...check, commitSha, targetId }],
						},
					});
				const attempt = {
					sourceKind: "work_attempt",
					nextDueAt: later,
				} as const;
				await put(kernelRequests, { ...intake("wake-attempt"), ...attempt });
				const changes = async (targetIds: string[], workAttempts = false) => {
					const wake = { organizationId: "org", targetIds, workAttempts, now };
					return (await wakeRepositoryKernelRequests(db, wake)).meta.changes;
				};
				expect(await changes(["repo"])).toBe(1);
				expect(await changes([])).toBe(0);
				expect(await changes([], true)).toBe(1);
				expect(await getKernelRequest(db, intake("wake-match"))).toMatchObject({
					nextDueAt: now,
					snapshot: { checks: [{ targetId: "repo" }] },
				});
			},
		);

		it.runIf(store === "postgres")(
			"fences Home and local reports against stale versions, revoked access, cancellation and successors",
			async () => {
				const delivery = { intentId: "intent", status: "pending" } as const;
				const report = {
					...snapshot,
					acceptanceKey: "key",
					delivery: { ...delivery, receiptRef: null },
				};
				await put(organizationMembers, {
					id: "member",
					organizationId: "org",
					descopeUserId: "owner",
					email: "owner@example.com",
					status: "active",
				});
				await receiveKernelRequest(db, {
					...intake("report"),
					snapshot: report,
				});
				const session = { harness: "codex", sessionKey: "session" } as const;
				await put(agentSessionRequests, {
					id: "local",
					organizationId: "org",
					userId: "owner",
					...session,
					kind: "request",
					text: "Example",
					status: "open",
					sourceAt: now,
					sourceKey: "prompt:1",
					statusChangedAt: now,
				});
				await receiveKernelRequest(db, {
					...intake("local-report"),
					sourceKind: "agent_session_request",
					sourceId: "local",
					snapshot: report,
				});
				const home = {
					...intake("report"),
					expectedVersion: 1,
					acceptanceKey: "key",
					attemptId: "attempt",
					workItemId: "work",
					intentId: "intent",
					conversationId: "home",
					runId: "home-run",
					messageId: "message",
					now,
					payload: { content: "Verified", metadata: { requestId: "report" } },
					evidence: "Verified",
				};
				const local = { ...home, id: "local-report", sourceId: "local" };
				const expectBothRefused = async (patch = {}) => {
					expect(
						await publishKernelRequestReport(db, { ...home, ...patch }),
					).toBeUndefined();
					expect(
						await publishLocalKernelRequestReport(db, { ...local, ...patch }),
					).toBeUndefined();
				};
				for (const expectedVersion of [0, 2])
					await expectBothRefused({ expectedVersion });
				const members = coreTable(db, organizationMembers);
				const setMember = (status: "active" | "deactivated") =>
					db.update(members).set({ status }).where(eq(members.id, "member"));
				await setMember("deactivated");
				await expectBothRefused();
				await setMember("active");
				const work = coreTable(db, workItems);
				const setWork = (disposition: "accepted" | "cancelled") =>
					db.update(work).set({ disposition }).where(eq(work.id, "work"));
				await setWork("cancelled");
				await expectBothRefused();
				await setWork("accepted");
				const grants = coreTable(db, kernelConversationGrants);
				await put(kernelConversationGrants, {
					id: "grant",
					organizationId: "org",
					conversationId: "home",
					granteeDescopeUserId: "other",
					access: "owner",
				});
				expect(await publishKernelRequestReport(db, home)).toBeUndefined();
				const events = coreTable(db, kernelRuntimeEvents);
				const reportEvents = () =>
					db
						.select()
						.from(events)
						.where(eq(events.conversationId, home.conversationId));
				expect(await reportEvents()).toHaveLength(0);
				await db.delete(grants).where(eq(grants.id, "grant"));
				for (let replay = 0; replay < 2; replay++)
					expect(await publishKernelRequestReport(db, home)).toMatchObject({
						id: "intent",
						payload: home.payload,
					});
				expect(await reportEvents()).toMatchObject([
					{ organizationId: home.organizationId, payload: home.payload },
				]);
				expect(await publishLocalKernelRequestReport(db, local)).toMatchObject({
					status: "done",
					evidence: "Verified",
				});
				const captured = (userId: string) =>
					listLocalRequestsForKernelCapture(db, {
						...session,
						organizationId: "org",
						userId,
						sourceAt: now,
					});
				expect(await captured("owner")).toMatchObject([
					{ id: "local", laneRunning: false },
				]);
				expect(await captured("other")).toEqual([]);
				const [admission] = await db
					.select()
					.from(coreTable(db, workAdmissions));
				await put(workAdmissions, { ...admission!, id: "admission-2" });
				await put(workAttempts, {
					...attemptBase,
					id: "successor",
					admissionId: "admission-2",
					attemptNumber: 2,
				});
				const next = { ...report.delivery, intentId: "next-intent" };
				await receiveKernelRequest(db, {
					...intake("successor-report"),
					snapshot: { ...report, delivery: next },
				});
				expect(
					await publishKernelRequestReport(db, {
						...home,
						id: "successor-report",
						intentId: "next-intent",
					}),
				).toBeUndefined();
				expect(
					await publishLocalKernelRequestReport(db, local),
				).toBeUndefined();
			},
		);

		it.runIf(store === "postgres")(
			"selects tenant policy without system autonomy and captures opted-in dispatchers once",
			async () => {
				const pack = { target: "tedi", status: "active" } as const;
				await put(policyPacks, {
					...pack,
					id: "system",
					name: "System",
					slug: "system-default",
					scope: "system",
					version: 100,
					publishedAt: now,
					definition: { gatingPolicy: { autonomy: { maxRisk: "medium" } } },
				});
				expect(
					await getActiveOrganizationPolicyPack(db, "other"),
				).toBeUndefined();
				expect(await getActivePolicyPackDefinition(db, "other")).toEqual({
					gatingPolicy: {},
				});
				await put(policyPacks, {
					...pack,
					id: "tenant",
					organizationId: "org",
					name: "Tenant",
					slug: "tenant",
					version: 1,
					publishedAt: now,
					definition: {
						governancePolicy: { autonomy: { policyPack: { id: "forged" } } },
						kernelRequestCoordinator: {
							enabled: true,
							workAttemptDelivery: {},
						},
					},
				});
				expect(await getActivePolicyPackDefinition(db, "org")).toMatchObject({
					governancePolicy: {
						autonomy: { policyPack: { id: "tenant", version: 1 } },
					},
				});
				const captureOrgs = () =>
					listDispatcherAttemptCaptureOrganizations(db, now);
				const uncaptured = (workItemIds?: string[]) =>
					listUncapturedDispatcherAttempts(db, {
						organizationId: "org",
						since: now,
						limit: 20,
						workItemIds,
					});
				expect(await captureOrgs()).toEqual([{ organizationId: "org" }]);
				expect(await uncaptured(["work"])).toMatchObject([
					{ id: "attempt", metadata: { dispatchVersion: 1 } },
				]);
				await receiveKernelRequest(db, {
					...intake("captured"),
					sourceKind: "work_attempt",
					sourceId: "attempt",
				});
				expect(await captureOrgs()).toEqual([]);
				expect(await uncaptured()).toEqual([]);
				const tedi = (organizationId: string) =>
					getOrganizationTedi(db, { id: "owner", organizationId });
				expect(await tedi("org")).toMatchObject({ id: "owner" });
				expect(await tedi("other")).toBeUndefined();
				const comment = {
					id: "c",
					orgId: "org",
					workItemId: "work",
					body: "x",
				};
				const system = {
					...comment,
					authorType: "system" as const,
					createdAt: now,
				};
				for (const inserted of [true, false])
					expect(await insertWorkItemCommentIfAbsent(db, system)).toBe(
						inserted,
					);
			},
		);

		it("scopes Home audit, wake and workstation references and maps JSON and timestamps", async () => {
			for (const [id, organizationId, traceId, timestamp] of [
				["audit", "org", "child", now],
				["audit-foreign", "other", "child", now],
				["audit-late", "org", "child", later],
				["audit-miss", "org", "else", now],
			] as const)
				await put(auditEvents, {
					id,
					organizationId,
					actorId: "owner",
					actorType: "user",
					action: "example",
					resourceType: "tool",
					metadata: { traceId },
					timestamp: new Date(timestamp),
				});
			const trace = { organizationId: "org", childRunIds: ["child"], limit: 9 };
			const span = { ...trace, from: new Date(now), to: new Date(now) };
			expect(await listHomeRunAuditReferences(db, span)).toEqual([
				{ id: "audit", traceId: "child" },
			]);
			const wake = { ...wakeRow, parentConversationId: "home", queuedAt: now };
			await put(kernelWakeQueue, [
				{ ...wake, id: "wake", childRunId: "child" },
				{
					...wake,
					id: "wake-other",
					childRunId: "child",
					organizationId: "other",
				},
			]);
			const receipts = await listHomeRunWakeReceipts(db, trace);
			expect(receipts).toMatchObject([{ id: "wake" }]);
			const station = { profileId: "general", ...stamps } as const;
			await put(workstations, { ...station, id: "station", status: "ready" });
			await put(workstationLeases, {
				...station,
				id: "lease",
				workstationId: "station",
				orgId: "org",
				kernelRunId: "home-run",
				status: "released",
				metadata: { proof: true },
			});
			const run = { kernelRunId: "home-run", limit: 9 };
			const leases = (organizationId: string) =>
				listHomeRunWorkstationReferences(db, { ...run, organizationId });
			expect(await leases("org")).toEqual([
				{ id: "lease", workItemId: null, metadata: { proof: true } },
			]);
			expect(await leases("other")).toEqual([]);
		});

		it("reads opening authorship and backfills only the unstamped tenant row", async () => {
			const conversationId = "home:old-origin";
			const candidate = { conversationId, createdAt: now };
			for (const org of ["org", "other"]) {
				const row = { ...candidate, organizationId: org };
				const at = { id: `${org}:c`, lastMessageAt: later };
				await put(kernelConversations, { ...row, ...at });
				const author = { type: "api_key", id: org };
				await put(kernelRuntimeEvents, {
					...row,
					id: `opening:${org}`,
					kind: "message.received",
					payload: { role: "user", author },
				});
			}
			expect(
				await listKernelConversationOpeningTurns(db, "org", [candidate]),
			).toEqual([
				{
					...candidate,
					id: "opening:org",
					origin: null,
					authorType: "api_key",
					authorId: "org",
				},
			]);
			const stamp = (origin: "agent" | "human") =>
				stampUnstampedKernelConversationOrigins(db, "org", [
					{ ...candidate, origin },
				]);
			expect(await stamp("agent")).toEqual([
				{ conversationId, origin: "agent" },
			]);
			expect(await stamp("human")).toEqual([]);
		});

		it.runIf(store === "postgres")(
			"merges core and partition steering withdrawals without crossing conversation scope",
			async () => {
				const ids = Array.from({ length: 105 }, (_, i) => `message-${i}`);
				const scope = { organizationId: "org", conversationId: "home" };
				const event = {
					...scope,
					kind: "message.progress" as const,
					createdAt: now,
				};
				await db.insert(coreKernelRuntimeEvents).values([
					{
						...event,
						id: steeringWithdrawalEventId("org", "core"),
						messageId: "core",
					},
					{ ...event, id: "unrelated-progress", messageId: "unrelated" },
				]);
				using logs = new DatabaseSync(":memory:");
				logs.exec(`CREATE TABLE kernel_runtime_events (
				id TEXT PRIMARY KEY, organization_id TEXT, conversation_id TEXT,
				kind TEXT, message_id TEXT
			)`);
				const insert = logs.prepare(
					"INSERT INTO kernel_runtime_events VALUES (?, ?, ?, ?, ?)",
				);
				for (const messageId of [...ids, "core"])
					insert.run(
						steeringWithdrawalEventId("org", messageId),
						"org",
						"home",
						"message.progress",
						messageId,
					);
				const reader = postgresClientView(db);
				configureLogStore(reader, { LOGS_DB: createD1Facade(logs) }, [], db);
				const input = {
					...scope,
					messageIds: [...ids, "core", "core", "unrelated"],
				};
				const result = await listWithdrawnSteeringMessageIds(reader, input);
				expect(result).toHaveLength(ids.length + 1);
				expect(new Set(result)).toEqual(new Set([...ids, "core"]));
				for (const wrong of [{ conversationId: "x" }, { organizationId: "x" }])
					expect(
						await listWithdrawnSteeringMessageIds(reader, {
							...input,
							...wrong,
						}),
					).toEqual([]);
			},
		);
	});
}
