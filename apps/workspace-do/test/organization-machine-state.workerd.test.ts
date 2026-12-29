import { env, runInDurableObject } from "cloudflare:test";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { expect, test } from "vite-plus/test";
import type { OrganizationInteractionStore } from "../src/organization-interaction-store";

const orgId = "interaction-store";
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
				| `machine${string}`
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

test("the organization queue recovers a never-claimed command only once; Stop wins before pickup", async () => {
	const owner = store(orgId);
	const firstExpiry = "2026-12-01T12:01:00.000Z";
	const reconnectedAt = "2026-12-01T12:01:20.000Z";
	const deadline = "2026-12-01T12:03:00.000Z";
	const create = (id: string) =>
		owner.machineCallCreate({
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
		owner.machineCallRead({ orgId, id, at: now });
	const recover = (id: string) =>
		owner.machineCommandRecover({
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
		await owner.machineCommandStop({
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
		owner.machineClaim({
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

test("Stop ends a chat reply a computer already answers, and its late answer is not kept", async () => {
	const owner = store(orgId);
	const machineName = "stop-mac";
	for (const tool of ["run_chat_turn", "run_command"] as const)
		await owner.machineCallCreate({
			orgId,
			call: { ...call(`stop-${tool}`), machineName, tool },
			maxWaiting: 20,
			at,
		});
	const round = (
		results?: Array<{ callId: string; ok: true; result: string }>,
	) =>
		owner.machineClaim({
			orgId,
			machineName,
			reporterId: "runner",
			limit: 10,
			results,
			at: later,
		});
	await round();
	const stop = (id: string) =>
		owner.machineCommandStop({ orgId, id, at: later });
	// A running command is stopped on the computer, which reports what it did.
	expect(await stop("stop-run_command")).toBe(false);
	expect(await stop("stop-run_chat_turn")).toBe(true);
	await round([{ callId: "stop-run_chat_turn", ok: true, result: "Too late" }]);
	expect(
		await owner.machineCallRead({ orgId, id: "stop-run_chat_turn", at: later }),
	).toMatchObject({ status: "done", result: "Stopped" });
});

test("a typed line without an answer ends as unknown, not as not run", async () => {
	const owner = store(orgId);
	const machineName = "terminal-mac";
	const late = "2026-12-01T12:10:00.000Z";
	for (const tool of ["terminal_write", "terminal_read"] as const)
		await owner.machineCallCreate({
			orgId,
			call: { ...call(tool), machineName, tool },
			maxWaiting: 20,
			at,
		});
	await owner.machineClaim({
		orgId,
		machineName,
		reporterId: "runner",
		limit: 10,
		at,
	});
	expect(
		await owner.machineCallRead({ orgId, id: "terminal_write", at: late }),
	).toMatchObject({
		status: "failed",
		error: expect.stringMatching(/^Unknown whether this was typed/),
	});
	expect(
		await owner.machineCallRead({ orgId, id: "terminal_read", at: late }),
	).toMatchObject({ error: "The machine did not answer in time" });
});

test("a local chat streams only from the runner signed in as its sender", async () => {
	const owner = store(orgId);
	const callId = "local-chat";
	await owner.machineCallCreate({
		orgId,
		call: { ...call(callId), tool: "run_local_chat_turn" },
		maxWaiting: 20,
		at,
	});
	const round = (
		reporterAccount: string,
		results?: Parameters<typeof owner.machineClaim>[0]["results"],
	) =>
		owner.machineClaim({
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
	const read = () => owner.machineCallRead({ orgId, id: callId, at: later });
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
	await owner.machineLeaseAcquire(lease(1, "a"));
	await owner.machineCallCreate({
		orgId,
		call: call("c1"),
		maxWaiting: 20,
		at,
	});
	const first = await owner.machineClaim({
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
	expect(await owner.machineLeaseAcquire(lease(2, "b"))).toEqual({
		current: true,
	});
	expect(await owner.machineLeaseAcquire(lease(1, "a"))).toEqual({
		current: false,
	});
	const stale = await owner.machineClaim({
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
		(await owner.machineCallRead({ orgId, id: "c1", at: later }))?.status,
	).toBe("claimed");

	// The reporter that does not own the claim is not acknowledged.
	const other = await owner.machineClaim({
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
	const stored = await owner.machineClaim(owned);
	if (stored.fenced) throw new Error("unreachable");
	expect(stored.answeredCallIds).toEqual(["c1"]);
	expect(stored.storedCalls).toHaveLength(1);
	const resent = await owner.machineClaim(owned);
	if (resent.fenced) throw new Error("unreachable");
	expect(resent.answeredCallIds).toEqual(["c1"]);
	expect(resent.storedCalls).toEqual([]);

	// An answer arriving after its call timed out was not stored, so it is
	// not acknowledged even though this reporter held the claim.
	await owner.machineCallCreate({
		orgId,
		call: call("c2"),
		maxWaiting: 20,
		at,
	});
	await owner.machineClaim({ ...owned, results: [] });
	const nextDay = "2026-12-02T12:00:00.000Z";
	expect(
		(await owner.machineCallRead({ orgId, id: "c2", at: nextDay }))?.status,
	).toBe("failed");
	const late = await owner.machineClaim({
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
	await source.machineLeaseAcquire({
		orgId,
		machineName: "mac",
		epoch: 3,
		reporterId: "a",
		openedAt: 1,
	});
	for (const id of ["c1", "c2"])
		await source.machineCallCreate({
			orgId,
			call: call(id),
			maxWaiting: 20,
			at,
		});
	await source.machineClaim({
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
	const snapshot = await source.machineStateExport({ orgId });
	expect(snapshot.leasePayloadRevisions).toMatchObject([{ revision }]);
	expect(snapshot.calls).toHaveLength(2);

	// Lose the machine state, then bring back one call finished locally:
	// restoring must not reopen it.
	await runInDurableObject(source, (_object, state) => {
		for (const table of [
			"machine_tool_calls",
			"workstation_lease_revisions",
			"machine_connection_leases",
			"machine_state_restores",
		])
			state.storage.sql.exec(`DELETE FROM ${table}`);
	});
	const target = source;
	await target.machineCallCreate({
		orgId,
		call: call("c1"),
		maxWaiting: 20,
		at,
	});
	await target.machineClaim({
		orgId,
		machineName: "mac",
		reporterId: "z",
		limit: 1,
		at,
	});
	await target.machineClaim({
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
	const first = await target.machineStateRestore(restore);
	if ("refused" in first) throw new Error(first.refused);
	expect(first.replayed).toBe(false);
	expect(first.leasePayloads).toBe(1);
	const again = await target.machineStateRestore(restore);
	expect(again).toEqual({ ...first, replayed: true });

	const copy = await target.machineStateExport({ orgId });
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
	expect(copy.connectionLeases).toEqual(snapshot.connectionLeases);

	// A new restore into a store already holding the same revisions succeeds.
	const repeat = await target.machineStateRestore({
		...restore,
		restoreId: "restore-4",
	});
	if ("refused" in repeat) throw new Error(repeat.refused);

	expect(
		await target.machineStateRestore({
			...restore,
			restoreId: "restore-2",
			authorizedBy: "",
		}),
	).toHaveProperty("refused");
	expect(
		await target.machineStateRestore({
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
		owner.machineClaim({
			orgId,
			machineName: "mac",
			reporterId,
			limit: 10,
			at: iso(now),
		});
	const make = (id: string, now: number) =>
		owner.machineCallCreate({
			orgId,
			call: call(id),
			maxWaiting: 20,
			at: iso(now),
		});
	// Three calls settle on day 0: done, failed, and expired (never claimed).
	await make("old-done", start);
	await make("old-failed", start);
	await round("runner", start + 1000);
	await owner.machineClaim({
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
		owner.machineCallsList({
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
	await owner.machineClaim({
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
		owner.machineCallCreate({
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
		await owner.machineTediCalls({
			orgId,
			from: "2026-11-30T12:00:00.000Z",
			until: "2026-12-01T12:00:00.000Z",
		}),
	).toMatchObject([{ id: "inside", tediId: "t1", finishedAt: null }]);
});

test("only the claiming runner may attach a session and the final reply replaces it", async () => {
	const owner = store(orgId);
	const callId = "early-session";
	await owner.machineCallCreate({
		orgId,
		call: {
			...call(callId),
			tool: "run_command",
			input: JSON.stringify({ background: true, command: "date" }),
		},
		maxWaiting: 20,
		at,
	});
	const round = (
		reporterId: string,
		results?: Parameters<typeof owner.machineClaim>[0]["results"],
	) =>
		owner.machineClaim({
			orgId,
			machineName: "mac",
			reporterId,
			limit: 10,
			results,
			at: later,
		});
	const read = () => owner.machineCallRead({ orgId, id: callId, at: later });
	await round("runner");
	const partial = {
		callId,
		ok: true,
		partial: true as const,
		result: JSON.stringify({ sessionUrl: "https://chatgpt.com/c/abc" }),
	};
	await round("other", [partial]);
	await round("runner", [
		{ ...partial, result: '{"sessionUrl":"file:///tmp/secret"}' },
	]);
	expect(await read()).toMatchObject({ status: "claimed", result: null });
	expect(await round("runner", [partial])).toMatchObject({ storedCalls: [] });
	expect(await read()).toMatchObject({
		status: "claimed",
		result: partial.result,
	});
	await round("runner", [{ callId, ok: true, result: "Finished" }]);
	await round("runner", [partial]);
	expect(await read()).toMatchObject({ status: "done", result: "Finished" });
});
