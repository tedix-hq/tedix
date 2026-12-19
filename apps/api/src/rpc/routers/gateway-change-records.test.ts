import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import {
	encodeBase64,
	importVerifyingKey,
	verifyChain,
} from "@tedix/agent-governance/seal";
import type { GatewayChangeRecordBody } from "@tedix/api-contract/schemas/audit";
import { createDbClient } from "@tedix/db/client";
import type { OrganizationLogAppendInput } from "@tedix/db/queries/durable-sqlite/organization-log-rpc";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { installOrganizationLogFixture } from "../../../test/organization-log-fixture";
import { handleAutomationEventMessage } from "../../jobs/automation-event-dispatch";
import type { BaseContext } from "../orpc";
import { auditContractRouter } from "./audit";

const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";
const DECISION = {
	verdict: "allow",
	gate: "tool_scope",
	reason: "allowed",
	riskTier: "read",
	blastRadius: "none",
} as const;

type Member = typeof organizationMembers.$inferInsert;
type MemberRow = readonly [string, string, Member["role"], Member["status"]?];
type Db = ReturnType<typeof createDbClient>;

/** A store entry; `extra` overrides any field. */
const entry = (
	index: number,
	organizationId: string,
	recordedAt: string,
	resource: string,
	extra: Record<string, unknown> = {},
) =>
	({
		id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
		recordedAt,
		resource,
		operation: resource.slice("tool:".length),
		actor: { id: "user-1", kind: "user", organizationId },
		source: { surface: "mcp_gateway" },
		decision: DECISION,
		outcome: "applied",
		argsHash: `hash-${index}`,
		...extra,
	}) as unknown as OrganizationLogAppendInput;

async function membersDb(members: readonly MemberRow[]) {
	// The member table's organization reference is not under test here.
	const sqlite = new DatabaseSync(":memory:", {
		enableForeignKeyConstraints: false,
	});
	onTestFinished(() => sqlite.close());
	sqlite.exec(schemaDdl(organizationMembers));
	const facade = createD1Facade(sqlite);
	const db = createDbClient(facade);
	await db.insert(organizationMembers).values(
		members.map(([organizationId, descopeUserId, role, status]) => ({
			id: `${organizationId}:${descopeUserId}`,
			organizationId,
			descopeUserId,
			email: `${descopeUserId}@example.test`,
			role,
			status: status ?? "active",
		})),
	);
	return { facade, db };
}

const auditClient = (db: Db, env: unknown, context: Partial<BaseContext>) =>
	createRouterClient(auditContractRouter, {
		context: {
			db,
			env,
			headers: new Headers(),
			url: new URL("https://api.tedix.test/rpc/audit"),
			...context,
		} as BaseContext,
	});

const asUser = (
	organizationId: string,
	sub: string,
	permissions = ["analytics:read"],
): Partial<BaseContext> => ({
	authType: "user",
	organizationId,
	user: { sub, permissions, roles: [] } as unknown as BaseContext["user"],
});

it("stores gateway change records under the gateway's organization only", async () => {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	// No table exists: an append or list that looked anything up in the
	// main database would fail here. The organization's store holds them.
	const store = installOrganizationLogFixture();
	const db = createDbClient(createD1Facade(sqlite));
	const messages: unknown[] = [];
	const env = {
		ENVIRONMENT: "test",
		AUTOMATION_EVENTS: {
			send: async (body: unknown) => void messages.push(body),
		},
	} as unknown as CloudflareEnv;
	const gateway = (headers: Record<string, string> = {}, principal = true) =>
		auditClient(db, env, {
			headers: new Headers({ "X-Service-Binding": "true", ...headers }),
			...(principal ? { serviceBindingPrincipal: "mcp-edge" } : {}),
		});
	const client = (orgId: string) => gateway({ "X-Tedix-Org-Id": orgId });
	const first = client(ORG_A);
	const record = await first.appendChangeRecord({
		resource: "tool:get_example",
		operation: "get_example",
		actor: { id: "user-a", kind: "user", organizationId: "forged" },
		source: { surface: "mcp_gateway" },
		decision: DECISION,
		outcome: "applied",
		argsHash: "hash",
		undo: {
			kind: "compensating_call",
			call: {
				resource: "tool:get_example",
				operation: "get_example",
				args: { secret: "do-not-store" },
			},
		},
	} as Parameters<typeof first.appendChangeRecord>[0]);
	expect(record.actor.organizationId).toBe(ORG_A);
	expect(record.sequence).toBe(0);
	expect(await first.getChangeRecord({ id: record.id })).toBeNull();
	const message = messages.shift();
	const instant = { sleep: async () => {} };
	const deliver = () => handleAutomationEventMessage(env, message, {}, instant);
	const append = vi.spyOn(store.runtime, "organizationLogAppend");
	const overloaded = () =>
		new Error("The Durable Object is overloaded: private log details");
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	onTestFinished(() => {
		warn.mockRestore();
		append.mockRestore();
	});
	// A store that keeps shedding load sends the record back to the queue.
	for (let attempt = 0; attempt < 4; attempt++)
		append.mockRejectedValueOnce(overloaded());
	expect(await deliver()).toBe("retry");
	const [rawLog] = warn.mock.lastCall ?? [];
	expect(JSON.parse(String(rawLog))).toMatchObject({
		event: "gateway_change_record_queue.retry",
		changeRecordId: record.id,
		messageClass: ["overloaded"],
	});
	expect(rawLog).not.toContain("private log details");
	// A brief overload is waited out within the same delivery.
	append.mockRejectedValueOnce(overloaded());
	warn.mockClear();
	expect(await deliver()).toBe("ack");
	// So is a store that restarts because its Worker was deployed.
	append.mockRejectedValueOnce(
		new Error(
			"Durable Object reset because its code was updated: private log details",
		),
	);
	expect(await deliver()).toBe("ack");
	expect(warn).not.toHaveBeenCalled();
	expect(await handleAutomationEventMessage(env, message)).toBe("ack");
	expect(await handleAutomationEventMessage(env, message)).toBe("ack");
	const persisted = { ...record, sequence: 1 };
	expect(await first.listChangeRecords({})).toEqual([persisted]);
	expect(await first.getChangeRecord({ id: record.id })).toEqual(persisted);
	const stored = store.records(ORG_A);
	expect(stored).toHaveLength(1);
	expect(store.records(ORG_B)).toEqual([]);
	expect(JSON.stringify(stored)).not.toContain("do-not-store");

	// The gateway may name the record; naming it twice stores it once.
	const { sequence: _sequence, ...namedInput } = {
		...record,
		id: "33333333-3333-4333-8333-333333333333",
		recordedAt: "2026-11-18T10:00:00.000Z",
		operation: "named",
	};
	const namedReceipt = await first.appendChangeRecord(namedInput);
	expect(namedReceipt).toMatchObject({
		id: namedInput.id,
		recordedAt: namedInput.recordedAt,
		operation: "named",
	});
	await first.appendChangeRecord({ ...namedInput, operation: "changed" });
	for (const delivery of messages.splice(0))
		expect(await handleAutomationEventMessage(env, delivery)).toBe("ack");
	expect(await first.listChangeRecords({})).toEqual([
		persisted,
		{ ...namedReceipt, sequence: 2 },
	]);
	// `recorded_at` is stored in one form, so range reads can compare text.
	expect(
		await first.appendChangeRecord({
			...namedInput,
			id: "44444444-4444-4444-8444-444444444444",
			recordedAt: "2026-11-18T11:00:00+01:00",
		}),
	).toMatchObject({ recordedAt: "2026-11-18T10:00:00.000Z" });

	const other = client(ORG_B);
	expect(await other.listChangeRecords({})).toEqual([]);
	expect(await other.getChangeRecord({ id: record.id })).toBeNull();

	const orgA = { "X-Tedix-Org-Id": ORG_A };
	for (const refused of [
		gateway(),
		client("system"),
		gateway(orgA, false),
		gateway({ ...orgA, "X-Tedix-Caller-Type": "mcp-edge-user" }),
		gateway({ ...orgA, "X-Tedix-Mcp-Tool-Id": "append_change_record" }),
	])
		await expect(refused.listChangeRecords({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	await expect(
		auditClient(db, env, { headers: new Headers(orgA) }).listChangeRecords({}),
	).rejects.toMatchObject({ code: "UNAUTHORIZED" });
});

describe("owner and admin read of gateway change records", () => {
	const DAY = { from: "2026-11-18T00:00:00Z", until: "2026-11-19T00:00:00Z" };
	const sequences = (page: { records: { sequence: number }[] }) =>
		page.records.map((record) => record.sequence);

	async function ledger() {
		const { db } = await membersDb([
			[ORG_A, "owner-a", "owner"],
			[ORG_A, "admin-a", "admin"],
			[ORG_A, "member-a", "member"],
			[ORG_A, "viewer-a", "viewer"],
			[ORG_A, "former-admin-a", "admin", "suspended"],
			[ORG_B, "owner-b", "owner"],
		]);
		const store = installOrganizationLogFixture();
		const rows = [
			[ORG_A, "2026-11-17T23:59:59.999Z", "tool:get_example"],
			[ORG_A, "2026-11-18T00:00:00.000Z", "tool:get_example"],
			[ORG_B, "2026-11-18T09:00:00.000Z", "tool:get_example"],
			[ORG_A, "2026-11-18T10:00:00.000Z", "tool:send_example"],
			[ORG_A, "2026-11-18T11:00:00.000Z", "tool:get_example", "user-2"],
			[ORG_A, "2026-11-18T23:59:59.999Z", "tool:get_example"],
			[ORG_A, "2026-11-19T00:00:00.001Z", "tool:get_example"],
			[ORG_A, "2026-11-19T00:00:00.000Z", "tool:get_example"],
		] as const;
		for (const [
			index,
			[org, recordedAt, resource, actorId],
		] of rows.entries()) {
			const actor = {
				id: actorId ?? "user-1",
				kind: "user",
				organizationId: org,
			};
			const record = entry(index, org, recordedAt, resource, { actor });
			await store.runtime.organizationLogAppend(org, record);
		}
		const call = (context: Partial<BaseContext>) =>
			auditClient(db, { ENVIRONMENT: "test" }, context)
				.listGatewayChangeRecords;
		const member = (...args: Parameters<typeof asUser>) =>
			call(asUser(...args));
		const machine = (scopes: string[], actingFor?: string) =>
			call({
				authType: "apikey",
				organizationId: ORG_A,
				descopeUserId: actingFor,
				apiKey: {
					id: "key",
					organizationId: ORG_A,
					name: "machine-key",
					scopes,
				} as BaseContext["apiKey"],
			});
		return { member, machine, store };
	}

	it("returns only the caller's organization's records", async () => {
		const { member } = await ledger();
		const own = await member(ORG_A, "owner-a")(DAY);
		expect(own).toMatchObject({
			from: "2026-11-18T00:00:00.000Z",
			until: "2026-11-19T00:00:00.000Z",
			count: 4,
			nextAfterSequence: null,
		});
		expect(sequences(own)).toEqual([2, 3, 4, 5]);
		expect(
			own.records.every((record) => record.actor.organizationId === ORG_A),
		).toBe(true);
		expect((await member(ORG_A, "admin-a")(DAY)).count).toBe(4);
		expect(sequences(await member(ORG_B, "owner-b")(DAY))).toEqual([1]);

		// Reject both a forged organization input and cross-organization callers.
		await expect(
			member(ORG_A, "owner-a")({ ...DAY, organizationId: ORG_B } as typeof DAY),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		for (const [organizationId, sub] of [
			[ORG_B, "owner-a"],
			[ORG_A, "owner-b"],
		])
			await expect(member(organizationId, sub)(DAY)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
	});

	it("returns archive metadata only to the owning organization when no hot records remain", async () => {
		const { member, store } = await ledger();
		const archive = {
			archivedBefore: "2026-11-19T00:00:00.000Z",
			manifestKeys: ["change-record-evidence/v1/example/days/2026-11-18.json"],
			count: 0,
			records: [],
		};
		const range = store.runtime.organizationLogRange;
		store.runtime.organizationLogRange = async (org, ...args) =>
			org === ORG_A ? { status: "live", value: archive } : range(org, ...args);
		const other = await member(ORG_B, "owner-b")(DAY);
		expect(other.count).toBe(1);
		expect(other.archivedBefore).toBeUndefined();
		expect(other.manifestKeys).toBeUndefined();
		expect(await member(ORG_A, "owner-a")(DAY)).toMatchObject({
			...archive,
			nextAfterSequence: null,
		});
	});

	it("refuses everyone but an active owner or admin", async () => {
		const { member, machine } = await ledger();
		for (const refused of [
			member(ORG_A, "member-a"),
			member(ORG_A, "viewer-a"),
			member(ORG_A, "former-admin-a"),
			member(ORG_A, "stranger"),
			member(ORG_A, "owner-a", []),
			// A machine caller needs the read scope and a member to act for.
			machine(["analytics:read"]),
			machine(["analytics:read"], ""),
			machine(["analytics:read"], "member-a"),
			machine(["analytics:read"], "owner-b"),
			machine(["apps:read"], "owner-a"),
		])
			await expect(refused(DAY)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		expect((await machine(["analytics:read"], "owner-a")(DAY)).count).toBe(4);
	});

	it("counts the whole range whatever the page, and ends the range before until", async () => {
		const { member } = await ledger();
		const read = member(ORG_A, "owner-a");
		const first = await read({ ...DAY, limit: 3 });
		expect(first).toMatchObject({ count: 4, nextAfterSequence: 4 });
		expect(sequences(first)).toEqual([2, 3, 4]);
		const second = await read({ ...DAY, limit: 3, afterSequence: 4 });
		expect(second).toMatchObject({ count: 4, nextAfterSequence: null });
		expect(sequences(second)).toEqual([5]);

		// Moving `until` onto a record leaves it out; one millisecond later
		// takes it in.
		expect(
			sequences(await read({ from: DAY.from, until: "2026-11-18T10:00:00Z" })),
		).toEqual([2]);
		expect(
			sequences(
				await read({ from: DAY.from, until: "2026-11-18T10:00:00.001Z" }),
			),
		).toEqual([2, 3]);
		// An offset names the same instant.
		expect(
			(await read({ from: "2026-11-18T01:00:00+01:00", until: DAY.until }))
				.count,
		).toBe(4);
		for (const range of [
			{ from: DAY.until, until: DAY.from },
			{ from: DAY.from, until: DAY.from },
		])
			await expect(read(range)).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
	});

	it("filters by resource and actor, in the count as well as the page", async () => {
		const { member } = await ledger();
		const read = member(ORG_A, "owner-a");
		const byResource = await read({ ...DAY, resource: "tool:send_example" });
		expect(byResource.count).toBe(1);
		expect(sequences(byResource)).toEqual([3]);
		const byActor = await read({ ...DAY, actorId: "user-1", limit: 1 });
		expect(byActor).toMatchObject({ count: 3, nextAfterSequence: 2 });
		expect(sequences(byActor)).toEqual([2]);
		const both = await read({
			...DAY,
			resource: "tool:get_example",
			actorId: "user-2",
		});
		expect(both.count).toBe(1);
		expect(sequences(both)).toEqual([4]);
	});
});

describe("verifying an export offline", () => {
	const NOW = Date.parse("2026-11-19T12:00:00.000Z");
	const LATE_ID = "00000000-0000-4000-8000-000000000099";
	/** Every approval field, so the seal is shown to cover each one. */
	const lateApproval = {
		approverId: "owner-1",
		approvedAt: "2026-11-18T08:59:00.000Z",
		presentedHash: "a".repeat(64),
		approvalRequestId: "22222222-2222-4222-8222-222222222222",
		kind: "owner_request" as const,
		boundArgsHash: "b".repeat(64),
		singleUse: true,
		policy: {
			revisionId: "revision-1",
			ruleDigest: "c".repeat(64),
			descriptorDigest: "d".repeat(64),
			configHash: "e".repeat(64),
			ruleId: "rule-1",
		},
		reason: "remove the stale record",
	};

	async function sealedLedger() {
		const { facade, db } = await membersDb([
			[ORG_A, "owner-a", "owner"],
			[ORG_A, "member-a", "member"],
			[ORG_B, "owner-b", "owner"],
		]);
		const store = installOrganizationLogFixture();
		// Interleaved organizations; each store chains only its own records.
		for (let index = 0; index < 12; index++) {
			const organizationId = index % 3 === 2 ? ORG_B : ORG_A;
			await store.runtime.organizationLogAppend(
				organizationId,
				entry(
					index,
					organizationId,
					new Date(Date.UTC(2026, 10, 18, 10, index)).toISOString(),
					index % 2 ? "tool:send_example" : "tool:get_example",
				),
			);
		}
		const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
			"sign",
			"verify",
		])) as CryptoKeyPair;
		const env = {
			ENVIRONMENT: "test",
			DB: facade,
			CHANGE_RECORD_SIGNING_KEY: encodeBase64(
				new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)),
			),
			CHANGE_RECORD_SIGNING_KEY_ID: "change-records-2026",
		};
		// Two seals, so the export spans several checkpoints.
		const signer = {
			privateKey: pair.privateKey,
			keyId: env.CHANGE_RECORD_SIGNING_KEY_ID,
		};
		const sealedAt = new Date(NOW).toISOString();
		await store.seal(ORG_A, sealedAt, signer);
		await store.seal(ORG_B, sealedAt, signer);
		await store.runtime.organizationLogAppend(
			ORG_A,
			entry(99, ORG_A, "2026-11-18T09:00:00.000Z", "tool:send_example", {
				actor: { id: "user-2", kind: "agent", organizationId: ORG_A },
				source: { surface: "mcp_codemode" },
				argsHash: "hash-late",
				approval: lateApproval,
			}),
		);
		await store.seal(ORG_A, new Date(NOW + 120_000).toISOString(), signer);
		const audit = (organizationId: string, sub: string) =>
			auditClient(db, env, asUser(organizationId, sub));
		/** Read and verify every record and checkpoint of ORG_A. */
		const exportAndVerify = async () => {
			const client = audit(ORG_A, "owner-a");
			const { records } = await client.listGatewayChangeRecords({
				from: "2000-01-01T00:00:00Z",
				until: "2100-01-01T00:00:00Z",
				limit: 200,
			});
			const checkpoints = [];
			let afterLastSequence: number | undefined;
			let publicKey = null;
			do {
				const page = await client.listGatewayChangeRecordCheckpoints({
					limit: 1,
					afterLastSequence,
				});
				checkpoints.push(...page.checkpoints);
				publicKey = page.publicKey;
				afterLastSequence = page.nextAfterLastSequence ?? undefined;
			} while (afterLastSequence !== undefined);
			const verdict = await verifyChain({
				...JSON.parse(JSON.stringify({ records, checkpoints })),
				publicKey: pair.publicKey,
			});
			return { records, checkpoints, publicKey, verdict };
		};
		return { audit, publicKey: pair.publicKey, store, exportAndVerify };
	}

	it("verifies what the two reads return with only the public key", async () => {
		const { publicKey, store, exportAndVerify } = await sealedLedger();
		const exported = await exportAndVerify();
		expect(exported.records).toHaveLength(9);
		expect(exported.checkpoints.length).toBeGreaterThanOrEqual(2);
		expect(exported.verdict).toMatchObject({
			ok: true,
			recordsVerified: 9,
			checkpointsVerified: exported.checkpoints.length,
		});
		// The verifier holds the public key from elsewhere; the one the read
		// returns is the same key.
		const fromRead = await importVerifyingKey(exported.publicKey?.spki ?? "");
		expect(await crypto.subtle.exportKey("spki", fromRead)).toEqual(
			await crypto.subtle.exportKey("spki", publicKey),
		);

		// The approval evidence comes back whole and is under the seal.
		const late = exported.records.find((record) => record.id === LATE_ID);
		expect(late?.approval).toEqual(lateApproval);
		// The store's records, by reference, to tamper with them.
		const stored = store.records(ORG_A);
		const storedLate = stored.find(
			(record) => record.id === LATE_ID,
		) as unknown as GatewayChangeRecordBody;
		storedLate.approval = { ...lateApproval, boundArgsHash: "f".repeat(64) };
		expect((await exportAndVerify()).verdict).toMatchObject({
			ok: false,
			reason: "digest",
			sequence: late?.sequence,
		});
		storedLate.approval = lateApproval;

		// A record deleted from the store shows up in the next export.
		stored.splice(
			stored.findIndex((record) => record.id.endsWith("000000000007")),
			1,
		);
		expect((await exportAndVerify()).verdict).toMatchObject({
			ok: false,
			reason: "gap",
			sequence: 7,
		});
	});

	it("gives checkpoints only to an owner or admin of the organization", async () => {
		const { audit } = await sealedLedger();
		const checkpoints = (organizationId: string, sub: string, input = {}) =>
			audit(organizationId, sub).listGatewayChangeRecordCheckpoints(input);
		const own = await checkpoints(ORG_B, "owner-b");
		expect(own.checkpoints.length).toBeGreaterThan(0);
		for (const checkpoint of own.checkpoints)
			expect(checkpoint.organizationId).toBe(ORG_B);
		for (const [organizationId, sub] of [
			[ORG_A, "member-a"],
			[ORG_A, "owner-b"],
			[ORG_B, "owner-a"],
		] as const)
			await expect(checkpoints(organizationId, sub)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		await expect(
			checkpoints(ORG_A, "owner-a", { organizationId: ORG_B }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		// Sequence filters select overlapping checkpoints.
		const last = (await checkpoints(ORG_A, "owner-a")).checkpoints.at(-1);
		const fromLast = await checkpoints(ORG_A, "owner-a", {
			fromSequence: last?.lastSequence,
		});
		expect(fromLast.checkpoints.map((checkpoint) => checkpoint.id)).toEqual([
			last?.id,
		]);
	});
});
