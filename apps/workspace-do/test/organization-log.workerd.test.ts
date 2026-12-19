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

function body(n: number, organizationId: string) {
	return {
		resource: "tool:send_example",
		operation: "send_example",
		actor: { id: "user-1", kind: "user", organizationId },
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

function record(n: number, organizationId: string, recordedAt: string) {
	return { ...body(n, organizationId), id: id(n), recordedAt };
}

async function replaceBundle(
	manifestKey: string,
	manifest: DayManifest,
	index: number,
	bundle: EvidenceBundle,
) {
	const entry = manifest.checkpoints[index]!;
	const text = JSON.stringify(bundle);
	const hash = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(text),
	);
	entry.bundleSha256 = Array.from(new Uint8Array(hash), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	await bindings.R2_BUCKET.put(entry.bundleKey, text);
	await bindings.R2_BUCKET.put(manifestKey, JSON.stringify(manifest));
}

test("a new organization chains concurrent appends and archives a signed genesis checkpoint", async () => {
	const log = store();
	const append = (n: number) =>
		log.organizationLogAppend(
			ORG,
			record(n, ORG, `2026-11-20T09:00:0${n}.000Z`),
		);

	const first = await append(1);
	expect(first).toMatchObject({ status: "stored", record: { sequence: 1 } });
	expect(await append(1)).toEqual(first);
	await Promise.all([append(2), append(3)]);
	const bySubject = await log.organizationLogRange(
		ORG,
		{
			from: "2026-11-19T00:00:00.000Z",
			until: "2026-11-21T00:00:00.000Z",
			subjectId: SUBJECT,
		},
		{ limit: 100 },
	);
	expect(bySubject).toMatchObject({
		status: "live",
		value: { records: [{ id: id(2) }] },
	});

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
	const manifest = await (await bindings.R2_BUCKET.get(
		dayManifestKey(ORG, own.sealedAt.slice(0, 10)),
	))!.json<DayManifest>();
	expect(manifest.checkpoints.map((c) => c.bundleKey)).toEqual([
		own.evidenceBundleKey,
	]);
	const bundle = await (await bindings.R2_BUCKET.get(
		manifest.checkpoints[0]!.bundleKey,
	))!.json<EvidenceBundle>();

	const key = await importSigningKey(bindings.CHANGE_RECORD_SIGNING_KEY);
	expect(
		await verifyChain({
			records: bundle.records as never,
			checkpoints: [bundle.checkpoint],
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
			own.organizationLogAppend(
				organizationId,
				record(n, organizationId, new Date().toISOString()),
			);
		for (let n = 1; n < 500; n++) await append(n);
		const records = await Promise.all([append(500), append(501)]);
		expect(records).toMatchObject([
			{ status: "stored", record: { sequence: 500 } },
			{ status: "stored", record: { sequence: 501 } },
		]);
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
		await unkeyed.organizationLogAppend(
			organizationId,
			record(
				1,
				organizationId,
				new Date(Date.now() - 31 * 86_400_000).toISOString(),
			),
		);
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
		const oldRecord = new Date(now - 29 * dayMs).toISOString();
		await own.organizationLogAppend(
			organizationId,
			record(1, organizationId, oldRecord),
		);
		await own.alarm();
		await own.organizationLogAppend(
			organizationId,
			record(2, organizationId, cutoff),
		);
		await own.alarm();
		const checkpoints = await own.organizationLogCheckpoints(organizationId, {
			limit: 10,
		});
		if (checkpoints.status !== "live") throw new Error("not live");
		const last = checkpoints.value[1]!;
		const archiveDay = last.sealedAt.slice(0, 10);
		const manifestKey = dayManifestKey(organizationId, archiveDay);
		const manifestBody = await (await bindings.R2_BUCKET.get(
			manifestKey,
		))!.text();
		const bundleKey = last.evidenceBundleKey!;
		const bundleBody = await (await bindings.R2_BUCKET.get(bundleKey))!.text();
		const clock = vi.spyOn(Date, "now").mockReturnValue(future);
		try {
			const report = () =>
				own.organizationLogRetention(organizationId, {
					recordDay: oldRecord.slice(0, 10),
					archiveDay,
				});
			const refusesToPrune = async (message: string) => {
				await expect(own.alarm()).rejects.toThrow(message);
				expect(
					await own.organizationLogGet(organizationId, id(1)),
				).toMatchObject({ status: "live", value: { sequence: 1 } });
			};
			await bindings.R2_BUCKET.delete(manifestKey);
			await refusesToPrune("manifest is missing");
			await bindings.R2_BUCKET.put(manifestKey, manifestBody);
			await bindings.R2_BUCKET.delete(bundleKey);
			await refusesToPrune("bundle is missing");
			// A matching object hash is insufficient: the records must verify too,
			// also in a keyless bundle copied from the main database.
			const tampered = JSON.parse(bundleBody) as EvidenceBundle;
			tampered.records[0]!.argsHash = "changed";
			tampered.publicKey = null;
			await bindings.R2_BUCKET.put(bundleKey, JSON.stringify(tampered));
			await refusesToPrune("digest does not match");
			const manifest = JSON.parse(manifestBody) as DayManifest;
			for (const records of [tampered.records, []]) {
				await replaceBundle(manifestKey, manifest, 1, { ...tampered, records });
				await refusesToPrune(`Archive checkpoint does not verify: ${last.id}`);
			}
			expect(await report()).toMatchObject({
				status: "live",
				value: {
					range: { manifestKeys: [] },
					archive: { status: "unverified" },
				},
			});
			await bindings.R2_BUCKET.put(bundleKey, bundleBody);
			// A checkpoint copied from the main database, signed with an earlier
			// key, has a keyless bundle; its chain still verifies against the row.
			const restoredManifest = JSON.parse(manifestBody) as DayManifest;
			const copied = await (await bindings.R2_BUCKET.get(
				restoredManifest.checkpoints[0]!.bundleKey,
			))!.json<EvidenceBundle>();
			await replaceBundle(manifestKey, restoredManifest, 0, {
				...copied,
				publicKey: null,
				verification: { ...copied.verification, signature: "not_checked" },
			});
			await own.alarm();
			expect(await report()).toMatchObject({
				status: "live",
				value: {
					archive: {
						status: "verified",
						verifiedBundles: 2,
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
				await own.organizationLogCheckpoints(organizationId, { limit: 10 }),
			).toEqual(checkpoints);
			// The next append and checkpoint continue the chain after pruning.
			await own.organizationLogAppend(
				organizationId,
				record(3, organizationId, new Date(future).toISOString()),
			);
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

test("retention accepts copied sequence gaps but rejects broken checkpoint links", async () => {
	const organizationId = "org_log_legacy_gap";
	const log = store(organizationId);
	await runInDurableObject(log, async (instance) => {
		const own = instance as unknown as OrganizationLogStore;
		const sql = (instance as unknown as { ctx: DurableObjectState }).ctx.storage
			.sql;
		const now = Date.now();
		const recordedAt = new Date(now).toISOString();
		const firstAppend = await own.organizationLogAppend(
			organizationId,
			record(1, organizationId, recordedAt),
		);
		if (firstAppend.status !== "stored") throw new Error("not stored");
		await own.alarm();
		// Main's sequences were shared by every organization, so the next
		// copied record of this one can follow at sequence 4.
		const copied = body(4, organizationId);
		const digest = await recordDigest(
			GatewayChangeRecordSchema.parse({
				...record(4, organizationId, recordedAt),
				sequence: 4,
			}),
		);
		sql.exec(
			"INSERT INTO change_records (sequence, id, recorded_at, resource, actor_id, subject_id, record, record_digest, chain_hash) VALUES (4, ?, ?, ?, ?, ?, ?, ?, ?)",
			id(4),
			recordedAt,
			copied.resource,
			copied.actor.id,
			SUBJECT,
			JSON.stringify(copied),
			digest,
			await chainHash(firstAppend.record.chainHash, 4, digest),
		);
		sql.exec("UPDATE log_meta SET value = ? WHERE key = 'tail_sequence'", "4");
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

		// Keep the row and bundle consistent so only the cross-checkpoint link fails.
		const wrongDigest = "e".repeat(64);
		sql.exec(
			"UPDATE change_record_checkpoints SET previous_checkpoint_digest = ? WHERE id = ?",
			wrongDigest,
			gap!.id,
		);
		const broken = JSON.parse(bundleBody) as EvidenceBundle;
		broken.checkpoint.previousCheckpointDigest = wrongDigest;
		broken.publicKey = null;
		const manifest = JSON.parse(manifestBody) as DayManifest;
		await replaceBundle(manifestKey, manifest, 1, broken);

		const clock = vi.spyOn(Date, "now").mockReturnValue(now + 31 * 86_400_000);
		try {
			await expect(own.alarm()).rejects.toThrow(
				`Archive day checkpoint chain does not link: ${gap!.id}`,
			);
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
		metadata: { outer: { b: 1, a: 2 }, policy: "example" },
		ipAddress: null,
		userAgent: null,
		timestamp: 1795651200,
	};
	expect(await log.organizationAuditAppend(org, [event])).toEqual({
		status: "live",
		value: [event],
	});
	// A Postgres jsonb round trip reorders object keys.
	expect(
		await log.organizationAuditAppend(org, [
			{ ...event, metadata: { policy: "example", outer: { a: 2, b: 1 } } },
		]),
	).toEqual({ status: "live", value: [event] });
	await runInDurableObject(log, async (instance) => {
		const own = instance as unknown as OrganizationLogStore;
		await expect(
			own.organizationAuditAppend(org, [
				{ ...event, id: "audit-2" },
				{ ...event, action: "approval.rejected" },
			]),
		).rejects.toThrow("collision");
		await expect(
			own.organizationAuditAppend(org, [
				{ ...event, organizationId: "another-org" },
			]),
		).rejects.toThrow("organization mismatch");
	});
	expect(await log.organizationAuditGet(org, "audit-2")).toEqual({
		status: "live",
		value: null,
	});
	expect(
		await log.organizationAuditAppend(
			org,
			[{ ...event, timestamp: event.timestamp + 1 }],
			[event.id],
		),
	).toEqual({ status: "live", value: [event] });
	expect(await log.organizationAuditGet(org, event.id)).toEqual({
		status: "live",
		value: event,
	});
	expect(
		await store("another-org").organizationAuditGet("another-org", event.id),
	).toEqual({ status: "live", value: null });
});
