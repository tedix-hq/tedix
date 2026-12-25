import { env, runInDurableObject } from "cloudflare:test";
import { machineToolCalls, workstationLeases } from "@tedix/db/schema-pg/core";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { expect, test } from "vite-plus/test";
import type { OrganizationInteractionStore } from "../src/organization-interaction-store";
import { coreSql } from "./storage-fence-setup";

const orgId = "interaction-pilot";
const at = "2026-12-01T12:00:00.000Z";
const later = "2026-12-01T12:00:05.000Z";

function store(owner: string) {
	const { ORGANIZATION_INTERACTIONS } = env as unknown as {
		ORGANIZATION_INTERACTIONS: DurableObjectNamespace;
	};
	return durableObjectStubByName(
		ORGANIZATION_INTERACTIONS,
		env,
		`org:${owner}`,
	) as unknown as DurableObjectStub &
		Pick<
			OrganizationInteractionStore,
			Extract<
				keyof OrganizationInteractionStore,
				| `pilotMachine${string}`
				| `pilotWorkstation${string}`
				| "saveWorkstationLeaseRefs"
				| "readWorkstationLeaseRefs"
			>
		>;
}

const call = (id: string) => ({
	id,
	machineName: "mac",
	tool: "read_file" as const,
	input: JSON.stringify({ path: "a.txt" }),
	requestedByType: "user" as const,
	requestedById: "person",
});

test("history preflight counts only this organization's copies without initializing an idle store", async () => {
	const owner = store(orgId);
	const ids = ["local", "shared"];
	expect(await owner.pilotMachineCallCoverage({ orgId, ids })).toBe(0);
	await runInDurableObject(owner, (_, state) => {
		expect(
			state.storage.sql
				.exec("SELECT name FROM sqlite_master WHERE name='machine_tool_calls'")
				.toArray(),
		).toEqual([]);
	});
	await owner.pilotMachineCallCreate({
		orgId,
		call: call("local"),
		maxWaiting: 20,
		at,
	});
	expect(await owner.pilotMachineCallCoverage({ orgId, ids })).toBe(1);
	await runInDurableObject(owner, (instance) => {
		expect(() =>
			(instance as OrganizationInteractionStore).pilotMachineCallCoverage({
				orgId: "other",
				ids,
			}),
		).toThrow("organization mismatch");
	});
});

test("moves this organization's recent finished calls out of Postgres once", async () => {
	const owner = store(orgId);
	const daysAgo = (days: number) =>
		new Date(Date.now() - days * 86_400_000).toISOString();
	const shared = (id: string, org: string, days: number) => ({
		...call(id),
		orgId: org,
		status: "done" as const,
		result: `${id} result`,
		createdAt: daysAgo(days),
		finishedAt: daysAgo(days),
		expiresAt: daysAgo(days),
	});
	await coreSql.seed
		.insert(machineToolCalls)
		.values([
			shared("recent", orgId, 2),
			shared("expired", orgId, 31),
			shared("foreign", "other", 2),
		]);
	const list = async () =>
		(
			await owner.pilotMachineCallsList({
				orgId,
				from: daysAgo(40),
				until: daysAgo(0),
				writesOnly: false,
				order: "oldest",
				limit: 10,
			})
		).map((row) => row.id);
	expect(await Promise.all([list(), list()])).toEqual([["recent"], ["recent"]]);
	expect(await owner.pilotMachineCallRead({ orgId, id: "recent" })).toEqual(
		expect.objectContaining({ status: "done", result: "recent result" }),
	);
	await coreSql.seed
		.insert(machineToolCalls)
		.values([shared("later", orgId, 1)]);
	expect(await list()).toEqual(["recent"]);
});

test("the organization queue recovers a never-claimed command only once; Stop wins before pickup", async () => {
	const owner = store(orgId);
	const firstExpiry = "2026-12-01T12:01:00.000Z";
	const reconnectedAt = "2026-12-01T12:01:20.000Z";
	const deadline = "2026-12-01T12:03:00.000Z";
	const create = (id: string) =>
		owner.pilotMachineCallCreate({
			orgId,
			call: {
				...call(id),
				tool: "run_command",
				input: JSON.stringify({
					command: "uptime",
					background: true,
					workspaceCommandRetryDevice: "linked",
				}),
			},
			maxWaiting: 20,
			at,
		});
	const read = (id: string, now = reconnectedAt) =>
		owner.pilotMachineCallRead({ orgId, id, at: now });
	const recover = (id: string) =>
		owner.pilotMachineCommandRecover({
			orgId,
			id,
			firstExpiry,
			deadline,
			at: reconnectedAt,
		});
	await create("retry");
	await create("stopped");
	expect(await read("retry")).toMatchObject({
		status: "expired",
		claimedAt: null,
	});
	expect(await read("stopped")).toMatchObject({
		status: "expired",
		claimedAt: null,
	});
	expect(
		await owner.pilotMachineCommandStop({
			orgId,
			id: "stopped",
			at: reconnectedAt,
			stopExpiredAt: firstExpiry,
		}),
	).toBe(true);
	expect(await recover("stopped")).toBe(false);
	expect(await Promise.all([recover("retry"), recover("retry")])).toEqual([
		true,
		false,
	]);
	const claim = (deviceId: string) =>
		owner.pilotMachineClaim({
			orgId,
			machineName: "mac",
			reporterId: "runner",
			deviceId,
			limit: 10,
			at: reconnectedAt,
		});
	expect(await claim("other")).toMatchObject({ calls: [] });
	expect(await claim("linked")).toMatchObject({
		calls: [{ id: "retry", status: "claimed" }],
	});
	expect(await recover("retry")).toBe(false);
	expect(await claim("linked")).toMatchObject({ calls: [] });
});

test("a typed line without an answer ends as unknown, not as not run", async () => {
	const owner = store(orgId);
	const machineName = "terminal-mac";
	const late = "2026-12-01T12:10:00.000Z";
	for (const tool of ["terminal_write", "terminal_read"] as const)
		await owner.pilotMachineCallCreate({
			orgId,
			call: { ...call(tool), machineName, tool },
			maxWaiting: 20,
			at,
		});
	await owner.pilotMachineClaim({
		orgId,
		machineName,
		reporterId: "runner",
		limit: 10,
		at,
	});
	expect(
		await owner.pilotMachineCallRead({ orgId, id: "terminal_write", at: late }),
	).toMatchObject({
		status: "failed",
		error: expect.stringMatching(/^Unknown whether this was typed/),
	});
	expect(
		await owner.pilotMachineCallRead({ orgId, id: "terminal_read", at: late }),
	).toMatchObject({ error: "The machine did not answer in time" });
});

test("a local chat streams only from the runner signed in as its sender", async () => {
	const owner = store(orgId);
	const callId = "local-chat";
	await owner.pilotMachineCallCreate({
		orgId,
		call: { ...call(callId), tool: "run_local_chat_turn" },
		maxWaiting: 20,
		at,
	});
	const round = (
		reporterAccount: string,
		results?: Parameters<typeof owner.pilotMachineClaim>[0]["results"],
	) =>
		owner.pilotMachineClaim({
			orgId,
			machineName: "mac",
			reporterId: "runner",
			reporterAccount,
			limit: 10,
			results,
			at: later,
		});
	expect(await round("user:other")).toMatchObject({ calls: [] });
	expect(await round("user:person")).toMatchObject({ calls: [{ id: callId }] });
	const partial = { callId, ok: true, partial: true as const, result: "Hello" };
	await round("user:other", [partial]);
	const read = () =>
		owner.pilotMachineCallRead({ orgId, id: callId, at: later });
	expect(await read()).toMatchObject({ status: "claimed", result: null });
	expect(await round("user:person", [partial])).toMatchObject({
		storedCalls: [],
	});
	expect(await read()).toMatchObject({ status: "claimed", result: "Hello" });
	await round("user:person", [{ callId, ok: true, result: "Hello there" }]);
	await round("user:person", [partial]);
	expect(await read()).toMatchObject({ status: "done", result: "Hello there" });
});

test("a superseded lease epoch claims and stores nothing; the answer is acknowledged only when stored", async () => {
	const owner = store(orgId);
	const lease = (epoch: number, reporterId: string) => ({
		orgId,
		machineName: "mac",
		epoch,
		reporterId,
		openedAt: 1,
	});
	await owner.pilotMachineLeaseAcquire(lease(1, "a"));
	await owner.pilotMachineCallCreate({
		orgId,
		call: call("c1"),
		maxWaiting: 20,
		at,
	});
	const first = await owner.pilotMachineClaim({
		orgId,
		machineName: "mac",
		reporterId: "a",
		limit: 10,
		epoch: 1,
		at,
	});
	expect(first.fenced).toBe(false);
	if (first.fenced) throw new Error("unreachable");
	expect(first.calls.map((c) => c.id)).toEqual(["c1"]);

	// A competing connection takes the lease; the old epoch is refused whole.
	expect(await owner.pilotMachineLeaseAcquire(lease(2, "b"))).toEqual({
		current: true,
	});
	expect(await owner.pilotMachineLeaseAcquire(lease(1, "a"))).toEqual({
		current: false,
	});
	const stale = await owner.pilotMachineClaim({
		orgId,
		machineName: "mac",
		reporterId: "a",
		limit: 10,
		epoch: 1,
		results: [{ callId: "c1", ok: true, result: "x" }],
		at: later,
	});
	expect(stale).toEqual({ fenced: true });
	expect(
		(await owner.pilotMachineCallRead({ orgId, id: "c1", at: later }))?.status,
	).toBe("claimed");

	// The reporter that does not own the claim is not acknowledged.
	const other = await owner.pilotMachineClaim({
		orgId,
		machineName: "mac",
		reporterId: "b",
		limit: 10,
		epoch: 2,
		results: [{ callId: "c1", ok: true, result: "x" }],
		at: later,
	});
	if (other.fenced) throw new Error("unreachable");
	expect(other.answeredCallIds).toEqual([]);
	expect(other.storedCalls).toEqual([]);

	// The owner's answer is stored once; a resend is still acknowledged.
	const owned = {
		orgId,
		machineName: "mac",
		reporterId: "a",
		limit: 10,
		results: [{ callId: "c1", ok: true, result: "x" }],
		at: later,
	};
	const stored = await owner.pilotMachineClaim(owned);
	if (stored.fenced) throw new Error("unreachable");
	expect(stored.answeredCallIds).toEqual(["c1"]);
	expect(stored.storedCalls).toHaveLength(1);
	const resent = await owner.pilotMachineClaim(owned);
	if (resent.fenced) throw new Error("unreachable");
	expect(resent.answeredCallIds).toEqual(["c1"]);
	expect(resent.storedCalls).toEqual([]);

	// An answer arriving after its call timed out was not stored, so it is
	// not acknowledged even though this reporter held the claim.
	await owner.pilotMachineCallCreate({
		orgId,
		call: call("c2"),
		maxWaiting: 20,
		at,
	});
	await owner.pilotMachineClaim({ ...owned, results: [] });
	const nextDay = "2026-12-02T12:00:00.000Z";
	expect(
		(await owner.pilotMachineCallRead({ orgId, id: "c2", at: nextDay }))
			?.status,
	).toBe("failed");
	const late = await owner.pilotMachineClaim({
		...owned,
		results: [{ callId: "c2", ok: true, result: "late" }],
		at: nextDay,
	});
	if (late.fenced) throw new Error("unreachable");
	expect(late.answeredCallIds).toEqual([]);
	expect(late.storedCalls).toEqual([]);
});

test("restore rebuilds queue and lease payloads exactly, never reopens a call, and repeats safely", async () => {
	const source = store(orgId);
	await source.pilotMachineLeaseAcquire({
		orgId,
		machineName: "mac",
		epoch: 3,
		reporterId: "a",
		openedAt: 1,
	});
	for (const id of ["c1", "c2"])
		await source.pilotMachineCallCreate({
			orgId,
			call: call(id),
			maxWaiting: 20,
			at,
		});
	await source.pilotMachineClaim({
		orgId,
		machineName: "mac",
		reporterId: "a",
		limit: 1,
		epoch: 3,
		at,
	});
	const body = {
		orgId,
		leaseId: "lease-1",
		approvalIds: ["approval"],
		artifactRefs: ["artifact"],
		capabilities: ["shell" as const],
		adapters: [],
		// Numeric keys reorder when parsed; restore must still match them.
		metadata: { purpose: "restore test", "10": "a", "2": "b" },
	};
	const revision = await source.saveWorkstationLeaseRefs(body);
	expect(await source.saveWorkstationLeaseRefs(body)).toBe(revision);
	await coreSql.db.insert(workstationLeases).values({
		orgId,
		id: "lease-1",
		workstationId: "station",
		profileId: "general",
		workItemId: "work",
		attemptId: "attempt",
		status: "active",
		payloadRevision: revision,
		createdAt: at,
		updatedAt: at,
	});
	await source.pilotWorkstationLeaseSync({ orgId, leaseId: "lease-1" });
	const snapshot = await source.pilotMachineStateExport({ orgId });
	expect(JSON.parse(snapshot.leasePayloads[0]!.payload)).toEqual({
		capabilities: ["shell"],
		adapters: [],
		approvalIds: ["approval"],
		artifactRefs: ["artifact"],
		metadata: { purpose: "restore test", "10": "a", "2": "b" },
	});
	expect(snapshot.calls).toHaveLength(2);

	// Lose the machine state, then bring back one call finished locally:
	// restoring must not reopen it.
	await runInDurableObject(source, (_object, state) => {
		for (const table of [
			"machine_tool_calls",
			"workstation_lease_payloads",
			"workstation_lease_revisions",
			"machine_connection_leases",
			"machine_state_restores",
		])
			state.storage.sql.exec(`DELETE FROM ${table}`);
	});
	const target = source;
	await target.pilotMachineCallCreate({
		orgId,
		call: call("c1"),
		maxWaiting: 20,
		at,
	});
	await target.pilotMachineClaim({
		orgId,
		machineName: "mac",
		reporterId: "z",
		limit: 1,
		at,
	});
	await target.pilotMachineClaim({
		orgId,
		machineName: "mac",
		reporterId: "z",
		limit: 1,
		results: [{ callId: "c1", ok: true, result: "local" }],
		at,
	});
	const restore = {
		orgId,
		restoreId: "restore-1",
		authorizedBy: "admin",
		snapshot,
	};
	const first = await target.pilotMachineStateRestore(restore);
	if ("refused" in first) throw new Error(first.refused);
	expect(first.replayed).toBe(false);
	expect(first.leasePayloads).toBe(2);
	const again = await target.pilotMachineStateRestore(restore);
	expect(again).toEqual({ ...first, replayed: true });

	const copy = await target.pilotMachineStateExport({ orgId });
	expect(copy.leasePayloadRevisions).toEqual(snapshot.leasePayloadRevisions);
	expect(
		await target.readWorkstationLeaseRefs({
			orgId,
			leaseId: "lease-1",
			revision,
		}),
	).toMatchObject({ artifactRefs: ["artifact"], approvalIds: ["approval"] });
	expect(copy.calls.map((c) => c.id)).toEqual(snapshot.calls.map((c) => c.id));
	expect(copy.calls.find((c) => c.id === "c1")).toMatchObject({
		status: "done",
		result: "local",
	});
	expect(copy.calls.find((c) => c.id === "c2")).toEqual(
		snapshot.calls.find((c) => c.id === "c2"),
	);
	expect(copy.leasePayloads).toEqual(snapshot.leasePayloads);
	expect(copy.connectionLeases).toEqual(snapshot.connectionLeases);

	// A new restore into a store already holding the same revisions succeeds.
	const repeat = await target.pilotMachineStateRestore({
		...restore,
		restoreId: "restore-4",
	});
	if ("refused" in repeat) throw new Error(repeat.refused);

	expect(
		await target.pilotMachineStateRestore({
			...restore,
			restoreId: "restore-2",
			authorizedBy: "",
		}),
	).toHaveProperty("refused");
	expect(
		await target.pilotMachineStateRestore({
			...restore,
			restoreId: "restore-3",
			snapshot: { ...snapshot, orgId: "other" },
		}),
	).toHaveProperty("refused");
});

test("a claim round deletes finished calls past the retention window and keeps open ones", async () => {
	const owner = store(orgId);
	const day = 24 * 60 * 60_000;
	const iso = (ms: number) => new Date(ms).toISOString();
	const start = Date.parse(at);
	const round = (reporterId: string, now: number) =>
		owner.pilotMachineClaim({
			orgId,
			machineName: "mac",
			reporterId,
			limit: 10,
			at: iso(now),
		});
	const make = (id: string, now: number) =>
		owner.pilotMachineCallCreate({
			orgId,
			call: call(id),
			maxWaiting: 20,
			at: iso(now),
		});
	// Three calls settle on day 0: done, failed, and expired (never claimed).
	await make("old-done", start);
	await make("old-failed", start);
	await round("runner", start + 1000);
	await owner.pilotMachineClaim({
		orgId,
		machineName: "mac",
		reporterId: "runner",
		limit: 10,
		results: [
			{ callId: "old-done", ok: true, result: "x" },
			{ callId: "old-failed", ok: false, error: "boom" },
		],
		at: iso(start + 2000),
	});
	await make("old-expired", start + 3000);
	await round("runner", start + 200_000);
	// Day 29: the finished ones are still inside the window.
	await round("runner", start + 29 * day);
	const calls = () =>
		owner.pilotMachineCallsList({
			orgId,
			from: iso(start - day),
			until: iso(start + 60 * day),
			writesOnly: false,
			order: "oldest",
			limit: 100,
		});
	const ids = async () => (await calls()).map((c) => c.id).sort();
	expect(await ids()).toEqual(["old-done", "old-expired", "old-failed"]);
	// Day 31: a fresh pending call and a claimed one stay; the old finished go.
	await make("claimed", start + 31 * day - 1000);
	await round("runner", start + 31 * day - 500);
	await make("pending", start + 31 * day - 400);
	await owner.pilotMachineClaim({
		orgId,
		machineName: "other",
		reporterId: "runner",
		limit: 10,
		at: iso(start + 31 * day),
	});
	expect(await ids()).toEqual(["claimed", "pending"]);
	const status = Object.fromEntries(
		(await calls()).map((c) => [c.id, c.status]),
	);
	expect(status).toEqual({ claimed: "claimed", pending: "pending" });
});

test("the scorecard counts only tedi calls queued inside its window", async () => {
	const owner = store(orgId);
	const make = (id: string, requestedByType: "tedi" | "user", at: string) =>
		owner.pilotMachineCallCreate({
			orgId,
			call: { ...call(id), requestedByType, requestedById: "t1" },
			maxWaiting: 20,
			at,
		});
	await make("before", "tedi", "2026-11-30T11:59:59.999Z");
	await make("inside", "tedi", "2026-12-01T11:00:00.000Z");
	await make("person", "user", "2026-12-01T11:00:00.000Z");
	await make("after", "tedi", "2026-12-01T12:00:00.001Z");
	expect(
		await owner.pilotMachineTediCalls({
			orgId,
			from: "2026-11-30T12:00:00.000Z",
			until: "2026-12-01T12:00:00.000Z",
		}),
	).toMatchObject([{ id: "inside", tediId: "t1", finishedAt: null }]);
});
