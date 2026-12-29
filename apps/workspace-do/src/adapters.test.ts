import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { verifyChain } from "@tedix/agent-governance/seal";
import { hashValue } from "@tedix/agent-governance/hash";
import type {
	CallDescription,
	ChangeRecordInput,
} from "@tedix/agent-governance/types";
import { SqlAccountabilityAdapter } from "./accountability-adapter";
import { SqlComplianceAdapter, type TurnHolds } from "./adapters";
import { FOLDER_SECRET_RESOURCE, STAGED_REASON } from "./approval-modes";
import type { WorkspaceStorage } from "./runtime";

function memoryStorage(): WorkspaceStorage {
	const db = new Database(":memory:");
	return {
		exec: <T>(sql: string, ...params: unknown[]) =>
			db.query(sql).all(...(params as never[])) as T[],
		run: (sql, ...params) => {
			if (params.length) db.query(sql).run(...(params as never[]));
			else db.exec(sql);
		},
		get: () => undefined,
		put: () => {},
		delete: () => {},
	};
}

const input: ChangeRecordInput = {
	resource: "output:o1",
	operation: "write",
	actor: { id: "member", kind: "user" },
	source: { surface: "workspace_object" },
	decision: {
		verdict: "allow",
		gate: "tool_scope",
		reason: "allowed",
		riskTier: "bounded_write",
		blastRadius: "single_resource",
	},
	outcome: "applied",
	argsHash: "hash",
};

test("a workspace ledger export verifies with the gateway's verifyChain, rows from before chaining included", async () => {
	const storage = memoryStorage();
	const ledger = new SqlAccountabilityAdapter(storage, {
		productSha: "abc123",
	});
	const old = {
		...input,
		id: "old",
		sequence: 1,
		recordedAt: "2026-11-01T00:00:00.000Z",
	};
	storage.run(
		"INSERT INTO change_records (sequence, id, recorded_at, resource, operation, actor_id, outcome, record) VALUES (1, 'old', ?, 'output:o1', 'write', 'member', 'applied', ?)",
		old.recordedAt,
		JSON.stringify(old),
	);
	await Promise.all([ledger.append(input), ledger.append(input)]);

	const { records, truncated } = await ledger.export();
	expect(truncated).toBe(false);
	expect(records.map((r) => r.sequence)).toEqual([1, 2, 3]);
	expect(records[2]).toMatchObject({
		schemaVersion: 2,
		environment: { productSha: "abc123" },
	});
	expect(
		await verifyChain({ records, checkpoints: [], publicKey: null }),
	).toMatchObject({ ok: true, recordsVerified: 3, unsealedRecords: 0 });

	const tampered = records.map((r, i) =>
		i === 1 ? { ...r, environment: { productSha: "other" } } : r,
	);
	expect(
		await verifyChain({ records: tampered, checkpoints: [], publicKey: null }),
	).toMatchObject({ ok: false, reason: "digest", sequence: 2 });
});

test.each([
	{ count: 1_500, exportedCount: 1_500, truncated: false },
	{ count: 10_001, exportedCount: 10_000, truncated: true },
])(
	"workspace ledger export of $count records reports when it reaches the cap",
	async ({ count, exportedCount, truncated }) => {
		const storage = memoryStorage();
		const ledger = new SqlAccountabilityAdapter(storage);
		const recordedAt = "2026-11-01T00:00:00.000Z";
		for (let index = 1; index <= count; index++) {
			const sequence = index * 2;
			const id = `record-${sequence}`;
			const record = { ...input, id, sequence, recordedAt };
			storage.run(
				"INSERT INTO change_records (sequence, id, recorded_at, resource, operation, actor_id, outcome, record) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
				sequence,
				id,
				recordedAt,
				record.resource,
				record.operation,
				record.actor.id,
				record.outcome,
				JSON.stringify(record),
			);
		}

		const result = await ledger.export();
		expect(result.truncated).toBe(truncated);
		expect(result.records.map(({ sequence }) => sequence)).toEqual(
			Array.from({ length: exportedCount }, (_, index) => (index + 1) * 2),
		);
		expect(result.lastSequence).toBe(truncated ? exportedCount * 2 : undefined);
		if (truncated) {
			const rest = await ledger.list({ afterSequence: result.lastSequence });
			expect(rest.map(({ sequence }) => sequence)).toEqual([count * 2]);
		}
	},
);

describe("the gate stages a person's file and Work writes in the asking modes", () => {
	const gate = (
		mode: TurnHolds["mode"],
		personSent = true,
		storage = memoryStorage(),
	) =>
		new SqlComplianceAdapter(storage, { writesNeedApproval: true }).under({
			turnId: "t1",
			mode,
			computerReadsHeld: false,
			personSent,
			approvedAll: () => false,
		});
	const call = (
		resource: string,
		operation: string,
		args: unknown[] = [{ outputId: "o1", expectedRevision: 1 }],
	): CallDescription => ({
		resource,
		operation,
		args,
		actor: { id: "u1", kind: "user", organizationId: "org1" },
		source: { surface: "workspace_object" },
		riskTier: "bounded_write",
		blastRadius: "single_resource",
	});

	test("a file with passwords in the chosen folder asks even in Auto", async () => {
		const secret = call(FOLDER_SECRET_RESOURCE, "read", [{ path: ".env" }]);
		secret.riskTier = "read";
		expect((await gate("auto").check(secret)).verdict).toBe("needs_approval");
		const change = call("folder", "edit", [{ path: "notes.md", edits: [] }]);
		expect((await gate("ask_for_changes").check(change)).verdict).toBe(
			"needs_approval",
		);
		expect((await gate("read_only").check(change)).verdict).toBe("deny");
	});

	test("app creation and workspace-file read grants run in effective Auto", async () => {
		const operations = [
			call("app", "create", [{ name: "Preview", reads: { listing: "o1" } }]),
			call("app", "allowRead", [{ appId: "app1", reads: { listing: "o1" } }]),
		];
		for (const operation of operations) {
			expect((await gate("auto").check(operation)).verdict).toBe("allow");
			expect((await gate("read_only").check(operation)).verdict).toBe("deny");
			for (const mode of ["ask_every_time", "ask_for_changes"] as const) {
				const decision = await gate(mode).check(operation);
				expect(decision.verdict).toBe("needs_approval");
				expect(decision.reason).not.toBe(STAGED_REASON);
			}
		}
	});

	test("account writes reach their canonical approval service except in Read only", async () => {
		for (const mode of ["auto", "ask_every_time", "ask_for_changes"] as const)
			expect(
				(await gate(mode).check(call("connected_account", "write"))).verdict,
			).toBe("allow");
		expect(
			(await gate("read_only").check(call("connected_account", "write")))
				.verdict,
		).toBe("deny");
	});

	test("a doc edit or a Work Item stages; nothing is allowed to run", async () => {
		for (const [mode, description] of [
			["ask_every_time", call("output", "create")],
			["ask_every_time", call("work", "comment")],
			["ask_for_changes", call("output", "edit")],
			["ask_for_changes", call("work", "create")],
		] as const)
			expect(await gate(mode).check(description)).toMatchObject({
				verdict: "needs_approval",
				reason: STAGED_REASON,
			});
	});

	test("what always asks, outside services, other turns and other modes never stage", async () => {
		const asking = gate("ask_for_changes");
		for (const decision of [
			await asking.check(
				call("output", "edit", [
					{ outputId: "o1", ops: [{ op: "delete", index: 0 }] },
				]),
			),
			await asking.check(
				call("output", "edit", [{ outputId: "o1", organizationId: "org2" }]),
			),
			await asking.check(
				call("tedi_tool", "call", [{ tool: "gmail_send_message" }]),
			),
			await asking.check(
				call("tedi_tool", "call", [{ tool: "linear_create_issue" }]),
			),
			await gate("ask_for_changes", false).check(call("output", "edit")),
		]) {
			expect(decision.verdict).toBe("needs_approval");
			expect(decision.reason).not.toBe(STAGED_REASON);
		}
		// Auto runs it; Read only refuses it.
		expect((await gate("auto").check(call("output", "edit"))).verdict).toBe(
			"allow",
		);
		expect(
			(await gate("read_only").check(call("output", "edit"))).verdict,
		).toBe("deny");
	});

	test("accepting runs the staged call once with the person's receipt", async () => {
		const storage = memoryStorage();
		const compliance = new SqlComplianceAdapter(storage, {
			writesNeedApproval: true,
		});
		const accepted = call("output", "revise", [
			{
				outputId: "o1",
				content: { kind: "document", blocks: [] },
				expectedRevision: 1,
			},
		]);
		compliance.recordApproval("a1", "approved", "u1", {
			resource: "output",
			operation: "revise",
			argsHash: await hashValue(accepted.args),
		});
		const review = gate("ask_for_changes", true, storage);
		const decision = await review.check(accepted);
		expect(decision.verdict).toBe("allow");
		await review.record(accepted, decision, { status: "applied" });
		expect(await review.check(accepted)).toMatchObject({
			verdict: "needs_approval",
			reason: STAGED_REASON,
		});
	});
});

test("a denial holds for the request it answered, not for a later message", async () => {
	const values = new Map<string, unknown>();
	const storage: WorkspaceStorage = {
		...memoryStorage(),
		get: <T>(key: string) => values.get(key) as T | undefined,
	};
	const compliance = new SqlComplianceAdapter(storage, {
		writesNeedApproval: true,
	});
	const save: CallDescription = {
		resource: "person",
		operation: "savePriorities",
		args: [{ text: "Ship it" }],
		actor: { id: "u1", kind: "user", organizationId: "org1" },
		source: { surface: "workspace_object" },
		riskTier: "bounded_write",
		blastRadius: "single_resource",
	};
	storage.run("CREATE TABLE approvals (approval_id TEXT, turn_id TEXT)");
	storage.run("INSERT INTO approvals VALUES ('a1', 'asked')");
	compliance.recordApproval("a1", "denied", "u1", {
		resource: save.resource,
		operation: save.operation,
		argsHash: await hashValue(save.args),
	});
	// The turn that reports the denial still answers the same message.
	values.set("create-origins:report", ["asked"]);
	const verdict = async (turnId: string) =>
		(
			await compliance
				.under({
					turnId,
					mode: "ask_for_changes",
					computerReadsHeld: false,
					approvedAll: () => false,
				})
				.check(save)
		).verdict;
	expect(await verdict("asked")).toBe("deny");
	expect(await verdict("report")).toBe("deny");
	expect(await verdict("later")).toBe("needs_approval");
});
