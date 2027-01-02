import { describe, expect, it } from "vite-plus/test";
import {
	ClaimMachineToolCallsInputSchema,
	MACHINE_IMAGE_DATA_PREFIX,
	MachineToolCallSchema,
} from "@tedix/api-contract/schemas/machine-tool-calls";
import { MACHINE_TOOL_RESULT_MAX_CHARS } from "@tedix/api-contract/schemas/machine-constants";
import type {
	OrganizationMachineClaimInput,
	OrganizationMachineRuntime,
} from "@tedix/db/queries/durable-sqlite/organization-machine-rpc";
import { MACHINE_TOOL_CALL_MAX_WAITING } from "@tedix/db/queries/machines/tool-calls";
import { createOrganizationMachineFixture } from "../../test/organization-machine-fixture";
import { createQueuedMachineCall } from "./organization-machine";

const T0 = "2026-11-19T10:00:00.000Z";
const after = (seconds: number) =>
	new Date(Date.parse(T0) + seconds * 1_000).toISOString();

type Create = Parameters<typeof createQueuedMachineCall>[1];
const create = (store: OrganizationMachineRuntime, params: Create) =>
	createQueuedMachineCall({ env: { WORKSPACE_RUNTIME: store } }, params);

let next = 0;
function queue(
	store: OrganizationMachineRuntime,
	overrides: Partial<Create> = {},
) {
	next += 1;
	return create(store, {
		id: `call-${String(next).padStart(3, "0")}`,
		orgId: "org",
		machineName: "studio",
		tool: "read_runner_state",
		input: "{}",
		requestedBy: { type: "tedi", id: "tedi-1" },
		at: T0,
		...overrides,
	});
}

async function claimRound(
	store: OrganizationMachineRuntime,
	input: OrganizationMachineClaimInput,
) {
	const round = await store.organizationMachineClaim(input);
	if (round.fenced) throw new Error("Unexpected fenced round");
	return { ...round, stored: round.storedCalls.length };
}

describe("machine tool calls", () => {
	it("limits both delivery and answers to the owner's current browser share", async () => {
		const store = createOrganizationMachineFixture().runtime;
		const base = {
			orgId: "org",
			machineName: "studio",
			reporterId: "runner",
			reporterAccount: "user:owner",
			at: after(1),
			limit: 10,
		};
		const share = { chat: "chat", tedi: "tedi-1", tabs: ["one"] };
		await store.organizationMachineLeaseAcquire({
			...base,
			epoch: 2,
			openedAt: Date.parse(base.at),
		});
		await queue(store, { id: "other-tool" });
		await queue(store, {
			id: "different-tedi",
			tool: "browser_tab",
			requestedBy: { type: "tedi", id: "tedi-2" },
			input:
				'{"action":"snapshot","tab":"one","commandSession":"chat","sharedBrowserOwner":"owner"}',
		});
		for (const [id, chat, tab, owner] of [
			["different-chat", "other", "one", "owner"],
			["different-tab", "chat", "two", "owner"],
			["different-account", "chat", "one", "another"],
			["match", "chat", "one", "owner"],
		] as const) {
			await queue(store, {
				id,
				tool: "browser_tab",
				input: JSON.stringify({
					action: "snapshot",
					tab,
					commandSession: chat,
					sharedBrowserOwner: owner,
				}),
			});
		}
		expect(
			await store.organizationSharedBrowserClaim({ ...base, share, epoch: 1 }),
		).toEqual({ fenced: true });
		expect(
			await store.organizationSharedBrowserClaim({ ...base, share, limit: 0 }),
		).toMatchObject({ calls: [] });
		const round = await store.organizationSharedBrowserClaim({
			...base,
			share,
			epoch: 2,
		});
		if (round.fenced) throw Error("fenced");
		expect(round.calls.map((row) => row.id)).toEqual(["match"]);
		const rest = await claimRound(store, base);
		expect(rest.calls).toHaveLength(5);
		const reply = await store.organizationSharedBrowserClaim({
			...base,
			share,
			epoch: 2,
			results: [...round.calls, ...rest.calls].map((row) => ({
				callId: row.id,
				ok: true,
				result: "done",
			})),
		});
		if (reply.fenced) throw Error("fenced");
		expect(reply.answeredCallIds).toEqual(["match"]);
	});
	it("keeps large JPEGs intact only for successful browser screenshot calls", async () => {
		const store = createOrganizationMachineFixture().runtime;
		const pictureCall = crypto.randomUUID();
		const snapshotCall = crypto.randomUUID();
		const textCall = crypto.randomUUID();
		await queue(store, {
			id: pictureCall,
			tool: "browser_tab",
			input: '{"action":"take_picture"}',
		});
		await queue(store, {
			id: snapshotCall,
			tool: "browser_tab",
			input: '{"action":"snapshot"}',
		});
		await queue(store, { id: textCall });
		const claim = { machineName: "studio", reporterId: "runner", limit: 3 };
		await claimRound(store, { ...claim, orgId: "org", at: after(1) });
		const jpeg = `${MACHINE_IMAGE_DATA_PREFIX}/9j/${"AAAA".repeat(30_000)}`;
		const input = ClaimMachineToolCallsInputSchema.parse({
			...claim,
			results: [pictureCall, snapshotCall, textCall].map((callId) => ({
				callId,
				ok: true,
				result: jpeg,
			})),
		});
		const round = await claimRound(store, {
			...input,
			orgId: "org",
			at: after(2),
		});
		const results = new Map(
			round.storedCalls.map((call) => [call.id, call.result]),
		);
		expect(results.get(pictureCall)).toBe(jpeg);
		expect(results.get(snapshotCall)).toHaveLength(
			MACHINE_TOOL_RESULT_MAX_CHARS,
		);
		expect(results.get(textCall)).toHaveLength(MACHINE_TOOL_RESULT_MAX_CHARS);
		expect(
			MachineToolCallSchema.parse({
				callId: pictureCall,
				machine: "studio",
				tool: "browser_tab",
				status: "done",
				result: results.get(pictureCall),
				createdAt: T0,
			}).result,
		).toBe(jpeg);
	});

	it("claims and answers only the machine and reporter's own queue", async () => {
		const store = createOrganizationMachineFixture().runtime;
		const at = T0;
		const call = {
			machineName: "studio",
			tool: "read_runner_state",
			input: "{}",
			requestedBy: { type: "tedi", id: "tedi" },
			at,
		} as const;
		for (const orgId of ["org", "other"])
			await create(store, {
				...call,
				id: `call-${orgId}`,
				orgId,
			});
		const claim = {
			orgId: "org",
			machineName: "studio",
			reporterId: "reporter",
			limit: 10,
			at,
		};
		expect((await claimRound(store, claim)).calls.map((x) => x.id)).toEqual([
			"call-org",
		]);
		const results = [{ callId: "call-org", ok: true, result: "answer" }];
		expect(
			(
				await claimRound(store, {
					...claim,
					reporterId: "wrong",
					results,
				})
			).stored,
		).toBe(0);
		await claimRound(store, { ...claim, results });
		expect(
			await store.organizationMachineCallRead({
				orgId: "org",
				id: "call-org",
				at,
			}),
		).toMatchObject({ status: "done", result: "answer" });
		expect(
			await store.organizationMachineCallRead({
				orgId: "other",
				id: "call-org",
				at,
			}),
		).toBeNull();
		expect(
			await store.organizationMachineCallsList({
				orgId: "org",
				from: at,
				until: "2026-11-28",
				writesOnly: false,
				order: "oldest",
				limit: 10,
			}),
		).toMatchObject([{ id: "call-org", resultChars: 6 }]);
	});

	it("keeps local chat claims and partial replies private to the sender's runner", async () => {
		const store = createOrganizationMachineFixture().runtime;
		const queued = await queue(store, {
			tool: "run_local_chat_turn",
			requestedBy: { type: "user", id: "owner" },
		});
		const unrelated = await queue(store, { machineName: "laptop" });
		const callId = queued!.id;
		const round = {
			orgId: "org",
			machineName: "studio",
			reporterId: "runner",
			limit: 5,
			at: T0,
		};
		const read = (id: string) =>
			store.organizationMachineCallRead({ orgId: "org", id, at: T0 });
		const claim = (
			account: string,
			results?: Parameters<typeof claimRound>[1]["results"],
		) =>
			claimRound(store, {
				...round,
				reporterAccount: `user:${account}`,
				results,
			});
		expect((await claim("other")).calls).toEqual([]);
		expect((await claim("owner")).calls.map(({ id }) => id)).toEqual([callId]);

		const result = {
			callId,
			ok: true,
			partial: true as const,
			result: "Hello",
		};
		await claim("other", [result]);
		await claim("other", [{ callId, ok: true, result: "Wrong account" }]);
		expect(await read(callId)).toMatchObject({
			status: "claimed",
			result: null,
		});
		const partial = await claim("owner", [result]);
		expect(partial.storedCalls).toEqual([]);
		expect(await read(callId)).toMatchObject({
			status: "claimed",
			result: "Hello",
		});
		await claim("owner", [{ ...result, result: "He" }]);
		expect(await read(callId)).toMatchObject({
			status: "claimed",
			result: "Hello",
		});
		expect(await read(unrelated!.id)).toMatchObject({
			status: "pending",
			result: null,
		});

		await claim("owner", [{ callId, ok: true, result: "Hello there" }]);
		await claim("owner", [result]);
		expect(await read(callId)).toMatchObject({
			status: "done",
			result: "Hello there",
		});
	});

	it("hands a machine its own waiting calls, oldest first, once", async () => {
		const store = createOrganizationMachineFixture().runtime;
		const first = await queue(store);
		const second = await queue(store, { at: after(1) });
		const third = await queue(store, { at: after(2) });
		await queue(store, { machineName: "laptop" });
		await queue(store, { orgId: "other" });

		const claim = {
			orgId: "org",
			machineName: "studio",
			reporterId: "reporter-1",
		};
		const one = await claimRound(store, {
			...claim,
			limit: 2,
			at: after(5),
		});
		expect(one.calls.map((call) => call.id)).toEqual([first!.id, second!.id]);
		expect(one.calls[0]).toMatchObject({
			status: "claimed",
			claimedByReporterId: "reporter-1",
			claimedAt: after(5),
		});
		const two = await claimRound(store, {
			...claim,
			reporterId: "reporter-2",
			limit: 10,
			at: after(6),
		});
		expect(two.calls.map((call) => call.id)).toEqual([third!.id]);
		expect(
			(await claimRound(store, { ...claim, limit: 10, at: after(7) })).calls,
		).toEqual([]);
	});

	it("claims the next edit to a workspace only after the first edit answers", async () => {
		const store = createOrganizationMachineFixture().runtime;
		const input = JSON.stringify({
			workspace: "workspace-1",
			path: "README.md",
		});
		const first = await queue(store, { tool: "edit_file", input });
		const second = await queue(store, {
			tool: "edit_file",
			input,
			at: after(1),
		});
		const read = await queue(store, { at: after(2) });
		const runner = { orgId: "org", machineName: "studio", limit: 5 };
		const round = (
			reporterId: string,
			seconds: number,
			results?: { callId: string; ok: boolean }[],
		) =>
			claimRound(store, {
				...runner,
				reporterId,
				at: after(seconds),
				results,
			});
		expect((await round("one", 3)).calls.map(({ id }) => id)).toEqual([
			first!.id,
			read!.id,
		]);
		expect((await round("two", 4)).calls).toEqual([]);
		expect(
			(await round("one", 5, [{ callId: first!.id, ok: true }])).calls.map(
				({ id }) => id,
			),
		).toEqual([second!.id]);
	});

	it("stores a result only for a call this reporter claimed", async () => {
		const store = createOrganizationMachineFixture().runtime;
		const mine = await queue(store);
		const theirs = await queue(store, { at: after(1) });
		const waiting = await queue(store, { at: after(2) });
		const claim = { orgId: "org", machineName: "studio" };
		await claimRound(store, {
			...claim,
			reporterId: "reporter-1",
			limit: 1,
			at: after(3),
		});
		await claimRound(store, {
			...claim,
			reporterId: "reporter-2",
			limit: 1,
			at: after(3),
		});

		const stored = await claimRound(store, {
			...claim,
			reporterId: "reporter-1",
			limit: 1,
			at: after(10),
			results: [
				{ callId: mine!.id, ok: true, result: "x".repeat(20_500) },
				{ callId: theirs!.id, ok: true, result: "stolen" },
				{ callId: "unknown", ok: false, error: "nope" },
			],
		});
		expect(stored.stored).toBe(1);
		// The same round trip claims the next waiting call.
		expect(stored.calls.map((call) => call.id)).toEqual([waiting!.id]);
		const done = await store.organizationMachineCallRead({
			orgId: "org",
			id: mine!.id,
			at: after(11),
		});
		expect(done).toMatchObject({ status: "done", finishedAt: after(10) });
		expect(done!.result).toHaveLength(20_000);
		expect(
			await store.organizationMachineCallRead({
				orgId: "org",
				id: theirs!.id,
				at: after(11),
			}),
		).toMatchObject({ status: "claimed", result: null });

		// A second answer for a finished call changes nothing.
		const again = await claimRound(store, {
			...claim,
			reporterId: "reporter-1",
			limit: 1,
			at: after(12),
			results: [{ callId: mine!.id, ok: false, error: "late" }],
		});
		expect(again.stored).toBe(0);
		// Another organization's runner with the same names stores nothing.
		const foreign = await claimRound(store, {
			orgId: "other",
			machineName: "studio",
			reporterId: "reporter-2",
			limit: 1,
			at: after(12),
			results: [{ callId: theirs!.id, ok: true, result: "cross" }],
		});
		expect(foreign.stored).toBe(0);
	});

	it("records a failure with a bounded reason", async () => {
		const store = createOrganizationMachineFixture().runtime;
		const call = await queue(store);
		const claim = {
			orgId: "org",
			machineName: "studio",
			reporterId: "reporter-1",
			limit: 1,
		};
		await claimRound(store, { ...claim, at: after(1) });
		await claimRound(store, {
			...claim,
			at: after(2),
			results: [{ callId: call!.id, ok: false, error: "e".repeat(1_500) }],
		});
		const row = await store.organizationMachineCallRead({
			orgId: "org",
			id: call!.id,
			at: after(3),
		});
		expect(row!.status).toBe("failed");
		expect(row!.error).toHaveLength(1_000);
	});

	it("expires a call nobody claimed and fails one nobody answered", async () => {
		const store = createOrganizationMachineFixture().runtime;
		const unclaimed = await queue(store);
		const read = (id: string, seconds: number) =>
			store.organizationMachineCallRead({
				orgId: "org",
				id,
				at: after(seconds),
			});
		expect((await read(unclaimed!.id, 59))!.status).toBe("pending");
		// An expired call is never handed to a runner.
		expect(
			(
				await claimRound(store, {
					orgId: "org",
					machineName: "studio",
					reporterId: "reporter-1",
					limit: 10,
					at: after(60),
				})
			).calls,
		).toEqual([]);
		expect(await read(unclaimed!.id, 61)).toMatchObject({
			status: "expired",
			error: null,
			finishedAt: after(60),
		});

		const unanswered = await queue(store, { at: after(100) });
		await claimRound(store, {
			orgId: "org",
			machineName: "studio",
			reporterId: "reporter-1",
			limit: 1,
			at: after(110),
		});
		expect((await read(unanswered!.id, 229))!.status).toBe("claimed");
		expect(await read(unanswered!.id, 230)).toMatchObject({
			status: "failed",
			error: "The machine did not answer in time",
		});
	});

	it("accepts a claimed file read when the folder permission prompt outlasts the normal answer window", async () => {
		const store = createOrganizationMachineFixture().runtime;
		const call = await queue(store, { tool: "read_file" });
		const runner = {
			orgId: "org",
			machineName: "studio",
			reporterId: "reporter-1",
			limit: 1,
		};
		await claimRound(store, { ...runner, at: after(1) });
		expect(
			(
				await store.organizationMachineCallRead({
					orgId: "org",
					id: call!.id,
					at: after(300),
				})
			)?.status,
		).toBe("claimed");
		expect(
			(
				await claimRound(store, {
					...runner,
					at: after(301),
					results: [{ callId: call!.id, ok: true, result: "README" }],
				})
			).stored,
		).toBe(1);
	});

	it("does not read another organization's call", async () => {
		const store = createOrganizationMachineFixture().runtime;
		const call = await queue(store);
		expect(
			await store.organizationMachineCallRead({
				orgId: "other",
				id: call!.id,
				at: T0,
			}),
		).toBeNull();
	});

	it("refuses a new call while too many wait for the machine", async () => {
		const store = createOrganizationMachineFixture().runtime;
		for (let i = 0; i < MACHINE_TOOL_CALL_MAX_WAITING; i++)
			expect(await queue(store)).not.toBeNull();
		expect(await queue(store)).toBeNull();
		// Another machine, and the same machine once the waiting calls expired,
		// still take calls.
		expect(await queue(store, { machineName: "laptop" })).not.toBeNull();
		expect(await queue(store, { at: after(61) })).not.toBeNull();
	});
});
