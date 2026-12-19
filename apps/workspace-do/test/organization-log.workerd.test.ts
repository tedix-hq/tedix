import {
	env,
	runDurableObjectAlarm,
	runInDurableObject,
} from "cloudflare:test";
import type { OrganizationLogStore } from "../src/organization-log";
import { expect, test, vi } from "vite-plus/test";
import {
	type DayManifest,
	type EvidenceBundle,
	dayManifestKey,
	evidenceBundleKey,
} from "@tedix/agent-governance/evidence";
import {
	chainHash,
	importSigningKey,
	recordDigest,
	verifyChain,
} from "@tedix/agent-governance/seal";
import { GatewayChangeRecordSchema } from "@tedix/api-contract/schemas/audit";
import type {
	OrganizationLogRuntime,
	OrganizationAuditRuntime,
	OrganizationAuditEvent,
} from "@tedix/db/queries/durable-sqlite/organization-log-rpc";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";

const ORG = "org_log_test";
const SUBJECT = "3f2b8c1e-6d4a-4f7b-9a2e-5c1d8e7f6a90";
const bindings = env as unknown as {
	ORGANIZATION_LOG: DurableObjectNamespace;
	R2_BUCKET: R2Bucket;
	CHANGE_RECORD_SIGNING_KEY: string;
};

function store(organizationId = ORG) {
	return durableObjectStubByName(
		bindings.ORGANIZATION_LOG,
		env,
		`org:${organizationId}`,
	) as unknown as OrganizationLogRuntime &
		OrganizationAuditRuntime &
		DurableObjectStub;
}

const id = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function body(n: number) {
	return {
		resource: "tool:send_example",
		operation: "send_example",
		actor: { id: "user-1", kind: "user", organizationId: ORG },
		source: { surface: "mcp_gateway" },
		decision: {
			verdict: "allow" as const,
			gate: "tool_scope" as const,
			reason: "allowed",
			riskTier: "bounded_write" as const,
			blastRadius: "single_resource" as const,
		},
		outcome: "applied" as const,
		argsHash: `hash-${n}`,
		...(n % 2 === 0
			? { subject: { kind: "work_item" as const, id: SUBJECT } }
			: {}),
	};
}

test("a new organization's store is live from its first append and seals it", async () => {
	const log = store();
	const append = (n: number) =>
		log.organizationLogAppend(ORG, {
			...body(n),
			id: id(n),
			recordedAt: new Date(Date.UTC(2026, 10, 20, 9, 0, n)).toISOString(),
		});

	// No history and no move: the first append is chained at sequence 1.
	const first = await append(1);
	if (first.status !== "stored") throw new Error("not stored");
	expect(first.record.sequence).toBe(1);
	// A retry of the same id returns the stored record.
	expect(await append(1)).toEqual(first);

	// A stored record reads back with the digest its content hashes to.
	const read = await log.organizationLogGet(ORG, id(1));
	if (read.status !== "live" || !read.value) throw new Error("not stored");
	const {
		recordDigest: storedDigest,
		chainHash: _chain,
		...content
	} = read.value;
	expect(await recordDigest(GatewayChangeRecordSchema.parse(content))).toBe(
		storedDigest,
	);

	// Concurrent appends chain one after another.
	const [a, b] = await Promise.all([append(2), append(3)]);
	expect([a.status, b.status]).toEqual(["stored", "stored"]);
	const range = await log.organizationLogRange(
		ORG,
		{ from: "2026-11-19T00:00:00.000Z", until: "2026-11-21T00:00:00.000Z" },
		{ limit: 100 },
	);
	if (range.status !== "live") throw new Error("not live");
	expect(range.value.records.map((r) => r.sequence)).toEqual([1, 2, 3]);
	expect(range.value.count).toBe(3);
	const bySubject = await log.organizationLogRange(
		ORG,
		{
			from: "2026-11-19T00:00:00.000Z",
			until: "2026-11-21T00:00:00.000Z",
			subjectId: SUBJECT,
		},
		{ limit: 100 },
	);
	expect(bySubject.status === "live" && bySubject.value.count).toBe(1);

	// The alarm closes a signed genesis checkpoint and archives it.
	expect(await runDurableObjectAlarm(log)).toBe(true);
	const checkpoints = await log.organizationLogCheckpoints(ORG, { limit: 10 });
	if (checkpoints.status !== "live") throw new Error("not live");
	expect(checkpoints.value).toHaveLength(1);
	const own = checkpoints.value[0]!;
	expect(own).toMatchObject({
		firstSequence: 1,
		lastSequence: 3,
		previousChainHash: null,
		previousCheckpointDigest: null,
	});
	expect(own.evidenceBundleKey).toBe(evidenceBundleKey(own));
	const manifest = (await (await bindings.R2_BUCKET.get(
		dayManifestKey(ORG, own.sealedAt.slice(0, 10)),
	))!.json()) as DayManifest;
	expect(manifest.checkpoints.map((c) => c.lastSequence)).toEqual([3]);

	const key = await importSigningKey(bindings.CHANGE_RECORD_SIGNING_KEY);
	expect(own.keyId).toBe(key.fingerprint);
	expect(
		await verifyChain({
			records: range.value.records as never,
			checkpoints: checkpoints.value.map((c) => ({
				...c,
				envelope: c.envelope ? JSON.parse(c.envelope) : null,
			})),
			publicKey: key.publicKey,
		}),
	).toMatchObject({ ok: true, recordsVerified: 3, checkpointsVerified: 1 });
});

test("appends at the checkpoint threshold succeed even when signing fails", async () => {
	const organizationId = "org_log_checkpoint_failure";
	const log = store(organizationId);
	await runInDurableObject(log, async (instance) => {
		const own = instance as unknown as {
			env: Record<string, unknown>;
		} & OrganizationLogStore;
		own.env = { ...own.env, CHANGE_RECORD_SIGNING_KEY: "invalid" };
		const append = (n: number) =>
			own.organizationLogAppend(organizationId, {
				...body(n),
				id: id(n),
				recordedAt: new Date().toISOString(),
			});
		for (let n = 1; n < 500; n++) await append(n);
		const records = await Promise.all([append(500), append(501)]);
		expect(records).toMatchObject([
			{ status: "stored", record: { sequence: 500 } },
			{ status: "stored", record: { sequence: 501 } },
		]);
		expect(await append(500)).toEqual(records[0]);
	});
});

test("without a signing key the store chains records but writes no checkpoint", async () => {
	const organizationId = "org_log_no_key";
	const log = store(organizationId);
	await runInDurableObject(log, async (instance) => {
		const unkeyed = instance as unknown as {
			env: Record<string, unknown>;
		} & OrganizationLogStore;
		unkeyed.env = { ...unkeyed.env, CHANGE_RECORD_SIGNING_KEY: undefined };
		const appended = await unkeyed.organizationLogAppend(organizationId, {
			...body(1),
			id: id(1),
			recordedAt: new Date(Date.now() - 31 * 86_400_000).toISOString(),
		});
		expect(appended.status).toBe("stored");
		await unkeyed.alarm();
		expect(
			await unkeyed.organizationLogCheckpoints(organizationId, { limit: 10 }),
		).toEqual({ status: "live", value: [] });
		expect(
			await unkeyed.organizationLogGet(organizationId, id(1)),
		).toMatchObject({ status: "live", value: { sequence: 1 } });
	});
});

test("retention keeps the whole day until its archive verifies, then exposes manifests and preserves checkpoints", async () => {
	const organizationId = "org_log_retention";
	const log = store(organizationId);
	await runInDurableObject(log, async (instance) => {
		const own = instance as unknown as OrganizationLogStore;
		const dayMs = 86_400_000;
		const now = Date.now();
		const future = now + 2 * dayMs;
		const cutoff = new Date(future - 30 * dayMs).toISOString();
		await own.organizationLogAppend(organizationId, {
			...body(1),
			id: id(1),
			recordedAt: new Date(now - 29 * dayMs).toISOString(),
		});
		await own.alarm();
		await own.organizationLogAppend(organizationId, {
			...body(2),
			id: id(2),
			recordedAt: cutoff,
		});
		await own.alarm();
		const checkpoints = await own.organizationLogCheckpoints(organizationId, {
			limit: 10,
		});
		if (checkpoints.status !== "live") throw new Error("not live");
		expect(checkpoints.value).toHaveLength(2);
		const last = checkpoints.value[1]!;
		const manifestKey = dayManifestKey(
			organizationId,
			last.sealedAt.slice(0, 10),
		);
		const manifestBody = await (await bindings.R2_BUCKET.get(
			manifestKey,
		))!.text();
		const bundleKey = last.evidenceBundleKey!;
		const bundleBody = await (await bindings.R2_BUCKET.get(bundleKey))!.text();
		const clock = vi.spyOn(Date, "now").mockReturnValue(future);
		try {
			const recordDay = new Date(now - 29 * dayMs).toISOString().slice(0, 10);
			const archiveDay = last.sealedAt.slice(0, 10);
			const report = () =>
				own.organizationLogRetention(organizationId, { recordDay, archiveDay });
			const retained = async () =>
				expect(
					await own.organizationLogGet(organizationId, id(1)),
				).toMatchObject({ status: "live", value: { sequence: 1 } });
			await bindings.R2_BUCKET.delete(manifestKey);
			await expect(own.alarm()).rejects.toThrow("manifest is missing");
			await retained();
			await bindings.R2_BUCKET.put(manifestKey, manifestBody);
			await bindings.R2_BUCKET.delete(bundleKey);
			await expect(own.alarm()).rejects.toThrow("bundle is missing");
			await retained();
			// A matching object hash is insufficient: the records must verify too,
			// also in a keyless bundle copied from the main database.
			const tampered = JSON.parse(bundleBody) as EvidenceBundle;
			tampered.records[0]!.argsHash = "changed";
			tampered.publicKey = null;
			const badBody = JSON.stringify(tampered);
			await bindings.R2_BUCKET.put(bundleKey, badBody);
			await expect(own.alarm()).rejects.toThrow("digest does not match");
			await retained();
			const manifest = JSON.parse(manifestBody) as DayManifest;
			const replaceBundle = async (index: number, bundle: EvidenceBundle) => {
				const text = JSON.stringify(bundle);
				const hash = await crypto.subtle.digest(
					"SHA-256",
					new TextEncoder().encode(text),
				);
				await bindings.R2_BUCKET.put(
					manifest.checkpoints[index]!.bundleKey,
					text,
				);
				manifest.checkpoints[index]!.bundleSha256 = Array.from(
					new Uint8Array(hash),
					(b) => b.toString(16).padStart(2, "0"),
				).join("");
				await bindings.R2_BUCKET.put(manifestKey, JSON.stringify(manifest));
			};
			const failures = vi.spyOn(console, "error").mockImplementation(() => {});
			try {
				await replaceBundle(1, tampered);
				await expect(own.alarm()).rejects.toThrow(
					`Archive checkpoint does not verify: ${last.id} ending at 2`,
				);
				await replaceBundle(1, { ...tampered, records: [] });
				await expect(own.alarm()).rejects.toThrow("does not verify");
				const logged = failures.mock.calls
					.map(([line]) => JSON.parse(String(line)))
					.filter(
						(e) => e.event === "organization_log.archive_checkpoint_unverified",
					);
				expect(logged).toMatchObject([
					{
						organizationId,
						day: archiveDay,
						checkpointId: last.id,
						lastSequence: 2,
						recordCount: 1,
						bundleRecords: 1,
						recordsVerified: null,
						reason: "digest",
						sequence: 2,
						signed: true,
						publicKey: null,
						signature: "verified",
					},
					{ recordsVerified: 0, bundleRecords: 0, reason: "count" },
				]);
			} finally {
				failures.mockRestore();
			}
			expect(await report()).toMatchObject({
				status: "live",
				value: {
					range: { liveBeforeCutoff: 1, manifestKeys: [] },
					archive: { status: "unverified", verifiedBundles: 0 },
				},
			});
			await retained();
			await bindings.R2_BUCKET.put(bundleKey, bundleBody);
			await bindings.R2_BUCKET.put(manifestKey, manifestBody);
			// A checkpoint copied from the main database, signed with an earlier
			// key, has a keyless bundle; its chain still verifies against the row.
			Object.assign(manifest, JSON.parse(manifestBody));
			const copied = (await (await bindings.R2_BUCKET.get(
				manifest.checkpoints[0]!.bundleKey,
			))!.json()) as EvidenceBundle;
			await replaceBundle(0, {
				...copied,
				publicKey: null,
				verification: { ...copied.verification, signature: "not_checked" },
			});
			expect(await report()).toMatchObject({
				value: {
					archive: {
						status: "verified",
						liveBeforeCutoff: 1,
						indexCoversVerifiedPrunedRecords: false,
					},
				},
			});
			await own.alarm();
			expect(await report()).toEqual({
				status: "live",
				value: {
					store: "organization-log",
					workspaceBuild: expect.any(String),
					observedAt: new Date(future).toISOString(),
					cutoff,
					range: {
						recordDay,
						liveBeforeCutoff: 0,
						liveAtOrAfterCutoff: 0,
						manifestKeys: [manifestKey],
						hasMoreManifestKeys: false,
					},
					archive: {
						day: archiveDay,
						manifestKey,
						status: "verified",
						retainedCheckpoints: 2,
						indexedCheckpoints: 1,
						liveBeforeCutoff: 0,
						liveAtOrAfterCutoff: 1,
						verifiedBundles: 2,
						verifiedRecords: 2,
						verifiedRecordsBeforeCutoff: 1,
						coveredCheckpointsBeforeCutoff: 1,
						indexCoversVerifiedPrunedRecords: true,
					},
				},
			});
			expect(await own.organizationLogGet(organizationId, id(1))).toEqual({
				status: "live",
				value: null,
			});
			expect(await own.organizationLogGet(organizationId, id(2))).toMatchObject(
				{ status: "live", value: { sequence: 2 } },
			);
			expect(
				await own.organizationLogRange(
					organizationId,
					{ from: new Date(now - 31 * dayMs).toISOString(), until: cutoff },
					{ limit: 10 },
				),
			).toEqual({
				status: "live",
				value: {
					records: [],
					count: 0,
					archivedBefore: cutoff,
					manifestKeys: [manifestKey],
				},
			});
			expect(
				await own.organizationLogRange(
					organizationId,
					{ from: cutoff, until: new Date(future).toISOString() },
					{ limit: 10 },
				),
			).toMatchObject({ status: "live", value: { count: 1 } });
			expect(
				await own.organizationLogCheckpoints(organizationId, { limit: 10 }),
			).toEqual(checkpoints);
			const restoredManifest = JSON.parse(manifestBody) as DayManifest;
			const archived = await Promise.all(
				restoredManifest.checkpoints.map(
					async (c) =>
						(await (await bindings.R2_BUCKET.get(
							c.bundleKey,
						))!.json()) as EvidenceBundle,
				),
			);
			const key = await importSigningKey(bindings.CHANGE_RECORD_SIGNING_KEY);
			expect(
				await verifyChain({
					records: archived.flatMap((b) => b.records) as never,
					checkpoints: archived.map((b) => b.checkpoint),
					publicKey: key.publicKey,
				}),
			).toMatchObject({ ok: true, recordsVerified: 2, checkpointsVerified: 2 });
			// The next append and checkpoint continue the chain after pruning.
			await own.organizationLogAppend(organizationId, {
				...body(3),
				id: id(3),
				recordedAt: new Date(future).toISOString(),
			});
			await own.alarm();
			const after = await own.organizationLogCheckpoints(organizationId, {
				limit: 10,
			});
			expect(after.status === "live" && after.value[2]).toMatchObject({
				firstSequence: 3,
				previousChainHash: last.headChainHash,
				previousCheckpointDigest: last.checkpointDigest,
			});
		} finally {
			clock.mockRestore();
		}
	});
});

test("retention accepts the sequence gaps of copied checkpoints and logs a broken day chain", async () => {
	const organizationId = "org_log_legacy_gap";
	const log = store(organizationId);
	await runInDurableObject(log, async (instance) => {
		const own = instance as unknown as OrganizationLogStore;
		const sql = (instance as unknown as { ctx: DurableObjectState }).ctx.storage
			.sql;
		const now = Date.now();
		const recordedAt = new Date(now).toISOString();
		await own.organizationLogAppend(organizationId, {
			...body(1),
			id: id(1),
			recordedAt,
		});
		await own.alarm();
		// Main's sequences were shared by every organization, so the next
		// copied record of this one can follow at sequence 4.
		const [tail] = sql
			.exec<{ value: string }>(
				"SELECT value FROM log_meta WHERE key = 'tail_chain_hash'",
			)
			.toArray();
		const digest = await recordDigest(
			GatewayChangeRecordSchema.parse({
				...body(4),
				id: id(4),
				sequence: 4,
				recordedAt,
			}),
		);
		sql.exec(
			"INSERT INTO change_records (sequence, id, recorded_at, resource, actor_id, subject_id, record, record_digest, chain_hash) VALUES (4, ?, ?, ?, ?, ?, ?, ?, ?)",
			id(4),
			recordedAt,
			body(4).resource,
			body(4).actor.id,
			SUBJECT,
			JSON.stringify(body(4)),
			digest,
			await chainHash(tail!.value, 4, digest),
		);
		sql.exec("UPDATE log_meta SET value = '4' WHERE key = 'tail_sequence'");
		await own.alarm();
		const checkpoints = await own.organizationLogCheckpoints(organizationId, {
			limit: 10,
		});
		if (checkpoints.status !== "live") throw new Error("not live");
		const [first, gap] = checkpoints.value;
		expect(gap).toMatchObject({ firstSequence: 4, lastSequence: 4 });
		const manifestKey = dayManifestKey(
			organizationId,
			gap!.sealedAt.slice(0, 10),
		);
		const manifestBody = await (await bindings.R2_BUCKET.get(
			manifestKey,
		))!.text();
		const bundleBody = await (await bindings.R2_BUCKET.get(
			gap!.evidenceBundleKey!,
		))!.text();

		// A real break in the day's chain is refused and logged with both links.
		const wrongDigest = "e".repeat(64);
		sql.exec(
			"UPDATE change_record_checkpoints SET previous_checkpoint_digest = ? WHERE id = ?",
			wrongDigest,
			gap!.id,
		);
		const broken = JSON.parse(bundleBody) as EvidenceBundle;
		broken.checkpoint.previousCheckpointDigest = wrongDigest;
		broken.publicKey = null;
		const brokenBody = JSON.stringify(broken);
		const manifest = JSON.parse(manifestBody) as DayManifest;
		manifest.checkpoints[1]!.bundleSha256 = Array.from(
			new Uint8Array(
				await crypto.subtle.digest(
					"SHA-256",
					new TextEncoder().encode(brokenBody),
				),
			),
			(b) => b.toString(16).padStart(2, "0"),
		).join("");
		await bindings.R2_BUCKET.put(gap!.evidenceBundleKey!, brokenBody);
		await bindings.R2_BUCKET.put(manifestKey, JSON.stringify(manifest));

		const clock = vi.spyOn(Date, "now").mockReturnValue(now + 31 * 86_400_000);
		const failures = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await expect(own.alarm()).rejects.toThrow(
				`Archive day checkpoint chain does not link: ${gap!.id} ending at 4`,
			);
			expect(
				failures.mock.calls
					.map(([line]) => JSON.parse(String(line)))
					.filter(
						(e) =>
							e.event === "organization_log.archive_checkpoint_chain_unlinked",
					),
			).toEqual([
				{
					event: "organization_log.archive_checkpoint_chain_unlinked",
					organizationId,
					day: gap!.sealedAt.slice(0, 10),
					checkpointId: gap!.id,
					previousCheckpointId: first!.id,
					mismatches: ["previousCheckpointDigest"],
					firstSequence: 4,
					minimumFirstSequence: 2,
					previousChainHash: first!.headChainHash,
					expectedPreviousChainHash: first!.headChainHash,
					previousCheckpointDigest: wrongDigest,
					expectedPreviousCheckpointDigest: first!.checkpointDigest,
					signed: true,
					keyId: gap!.keyId,
				},
			]);
			expect(await own.organizationLogGet(organizationId, id(1))).toMatchObject(
				{ status: "live", value: { sequence: 1 } },
			);

			// The intact copied chain verifies across the gap and is pruned.
			sql.exec(
				"UPDATE change_record_checkpoints SET previous_checkpoint_digest = ? WHERE id = ?",
				first!.checkpointDigest,
				gap!.id,
			);
			await bindings.R2_BUCKET.put(gap!.evidenceBundleKey!, bundleBody);
			await bindings.R2_BUCKET.put(manifestKey, manifestBody);
			await own.alarm();
		} finally {
			failures.mockRestore();
			clock.mockRestore();
		}
		for (const n of [1, 4])
			expect(await own.organizationLogGet(organizationId, id(n))).toEqual({
				status: "live",
				value: null,
			});
	});
});

test("audit delivery is immutable, replayable, atomic and isolated by organization", async () => {
	const org = "org_audit_delivery";
	const log = store(org);
	const event: OrganizationAuditEvent = {
		id: "audit-1",
		organizationId: org,
		actorId: "user-1",
		actorType: "user",
		action: "approval.approved",
		resourceType: "approval_request",
		resourceId: "request-1",
		metadata: { policy: "example" },
		ipAddress: null,
		userAgent: null,
		timestamp: 1795651200,
	};
	expect(await log.organizationAuditAppend(org, [event])).toEqual({
		status: "live",
		value: [event],
	});
	expect(await log.organizationAuditAppend(org, [event])).toEqual({
		status: "live",
		value: [event],
	});
	await runInDurableObject(log, async (instance) => {
		const own = instance as unknown as OrganizationLogStore;
		await expect(
			own.organizationAuditAppend(org, [
				{ ...event, id: "audit-2" },
				{ ...event, action: "approval.rejected" },
			]),
		).rejects.toThrow("collision");
	});
	expect(await log.organizationAuditGet(org, "audit-2")).toEqual({
		status: "live",
		value: null,
	});
	expect(await log.organizationAuditGet(org, event.id)).toEqual({
		status: "live",
		value: event,
	});
	const nested: OrganizationAuditEvent = {
		...event,
		id: "audit-3",
		metadata: { outer: { b: 1, a: 2 }, policy: "example" },
	};
	expect(await log.organizationAuditAppend(org, [nested])).toEqual({
		status: "live",
		value: [nested],
	});
	// A Postgres jsonb round trip reorders object keys; the same event must
	// still deduplicate instead of reporting a collision.
	expect(
		await log.organizationAuditAppend(org, [
			{
				...nested,
				metadata: { policy: "example", outer: { a: 2, b: 1 } },
			},
		]),
	).toEqual({ status: "live", value: [nested] });
	await runInDurableObject(log, async (instance) => {
		const own = instance as unknown as OrganizationLogStore;
		await expect(
			own.organizationAuditAppend(org, [
				{ ...event, organizationId: "another-org" },
			]),
		).rejects.toThrow("organization mismatch");
	});
	expect(
		await log.organizationAuditAppend(
			org,
			[{ ...event, timestamp: event.timestamp + 1 }],
			[event.id],
		),
	).toEqual({ status: "live", value: [event] });
	expect(
		await store("another-org").organizationAuditGet("another-org", event.id),
	).toEqual({ status: "live", value: null });
});
