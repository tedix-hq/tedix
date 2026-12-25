import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { generateKeyPairSync } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { importSigningKey, sealRun } from "@tedix/agent-governance/seal";
import {
	DAY_MANIFEST_FORMAT,
	EVIDENCE_BUNDLE_FORMAT,
} from "@tedix/agent-governance/evidence";
import {
	HISTORY_TABLES,
	type HistoryRead,
} from "@tedix/db/queries/history-export";
import type { HistoryBucket } from "./history-bucket";
import { archiveKeys, exportHistory, sha256 } from "./history-export";
import { verifyLedger } from "./history-ledger";
import { collectLedger } from "./history-ledger-collection";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0))
		await rm(root, { recursive: true, force: true });
});
const from = "2026-01-01T00:00:00.000Z";
const to = "2026-02-01T00:00:00.000Z";
const organization = "org_example";

function store() {
	const db = new Database(":memory:");
	for (const spec of HISTORY_TABLES) {
		db.exec(
			`CREATE TABLE ${spec.table} (id TEXT, ${spec.owner} TEXT${spec.time ? `, ${spec.time} ${spec.epoch ? "REAL" : "TEXT"}` : ""}, payload TEXT)`,
		);
	}
	const read: HistoryRead = async (sql, params) =>
		db.query(sql).all(...params) as Record<string, unknown>[];
	return { db, read };
}

/** Answers the named table with one row and every other query with none. */
function postgres(rows: Record<string, Record<string, unknown>> = {}) {
	const read: HistoryRead = async (sql) => {
		const table = Object.keys(rows).find((name) =>
			sql.includes(`FROM "${name}" WHERE`),
		);
		return table ? [{ row: JSON.stringify(rows[table]) }] : [];
	};
	return read;
}

function bucket() {
	const objects = new Map<string, Uint8Array>();
	const api: HistoryBucket = {
		list: async ({ prefix, continuationToken }) => {
			const keys = [...objects.keys()]
				.filter((key) => key.startsWith(prefix))
				.sort();
			const offset = Number(continuationToken ?? 0);
			return {
				contents: keys.slice(offset, offset + 1).map((key) => ({ key })),
				isTruncated: keys.length > offset + 1,
				nextContinuationToken: String(offset + 1),
			};
		},
		get: async (key) => {
			const bytes = objects.get(key);
			if (!bytes) throw new Error("Missing object");
			return bytes;
		},
		put: async (key, bytes) => {
			objects.set(key, bytes);
		},
	};
	return { objects, api };
}

test("signed post-cutover ledger and standalone exceptions verify offline with tenant isolation", async () => {
	const root = await mkdtemp(join(tmpdir(), "history-ledger-"));
	roots.push(root);
	const output = join(root, "pack");
	const logs = store();
	const { api, objects } = bucket();
	const pair = generateKeyPairSync("ed25519");
	const key = await importSigningKey(
		pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
	);
	const keys = { [key.fingerprint]: key.publicKeySpki };
	const records = [
		{ id: "context", recordedAt: "2025-12-31T23:59:59Z", sequence: 1 },
		{
			id: "post-cutover",
			recordedAt: "2026-01-02T00:00:00Z",
			sequence: 2,
			value: 0.000001,
		},
	];
	const sealed = await sealRun({
		organizationId: organization,
		records,
		previousChainHash: null,
		previousCheckpointDigest: null,
		sealedAt: "2026-02-02T00:00:00Z",
		signer: { privateKey: key.privateKey, keyId: key.fingerprint },
	});
	const bundle = {
		format: EVIDENCE_BUNDLE_FORMAT,
		checkpointId: "checkpoint",
		writtenAt: "2026-02-02T00:00:00Z",
		checkpoint: sealed.checkpoint,
		records: records.map((row, i) => ({ ...row, ...sealed.seals[i] })),
		publicKey: null,
		verification: { recordsVerified: 2, signature: "not_checked" },
	};
	const bundleKey = `change-record-evidence/v1/${organization}/000000000002-checkpoint.json`;
	const bytes = new TextEncoder().encode(JSON.stringify(bundle));
	objects.set(bundleKey, bytes);
	const dayKey = `change-record-evidence/v1/${organization}/days/2026-02-02.json`;
	objects.set(
		dayKey,
		new TextEncoder().encode(
			JSON.stringify({
				format: DAY_MANIFEST_FORMAT,
				organizationId: organization,
				day: "2026-02-02",
				updatedAt: bundle.writtenAt,
				checkpoints: [
					{
						checkpointId: "checkpoint",
						firstSequence: 1,
						lastSequence: 2,
						recordCount: 2,
						checkpointDigest: sealed.checkpoint.digest,
						bundleKey,
						bundleSha256: sha256(bytes),
					},
				],
			}),
		),
	);
	// The same records can survive in a historical bundle without a day manifest.
	objects.set(
		`change-record-evidence/v1/${organization}/historical-copy.json`,
		bytes,
	);
	const historicalRecord = {
		id: "historical-version",
		sequence: 2,
		recordedAt: "2026-01-02T00:00:00Z",
	};
	const historical = await sealRun({
		organizationId: organization,
		records: [historicalRecord],
		previousChainHash: null,
		previousCheckpointDigest: "a".repeat(64),
		sealedAt: "2026-01-03T00:00:00Z",
	});
	objects.set(
		`change-record-evidence/v1/${organization}/unsigned-exception.json`,
		new TextEncoder().encode(
			JSON.stringify({
				...bundle,
				checkpointId: "historical",
				checkpoint: historical.checkpoint,
				records: [{ ...historicalRecord, ...historical.seals[0] }],
			}),
		),
	);
	objects.set(
		"change-record-evidence/v1/org_other/private.json",
		new TextEncoder().encode("private"),
	);
	objects.set(
		`audit-exports/v1/${organization}/2026-01-02/00.jsonl.gz`,
		gzipSync(
			JSON.stringify({
				id: "audit-only",
				organizationId: organization,
				timestamp: "2026-01-02T00:00:00Z",
			}) + "\n",
		),
	);
	objects.set(
		"audit-exports/v1/org_other/2026-01-02/00.jsonl.gz",
		gzipSync("private"),
	);
	try {
		const receipt = await exportHistory({
			organization,
			from,
			to,
			output,
			// Postgres keeps microseconds; the pack must still verify offline.
			main: postgres({
				audit_events: {
					id: "audit-main",
					organization_id: organization,
					timestamp: 1767312000.123456,
				},
			}),
			logs: [{ binding: "LOGS_DB", read: logs.read }],
			bucket: api,
			verifier: new Uint8Array(
				await readFile(new URL("./verify-history-pack.py", import.meta.url)),
			),
			ledgerKeys: keys,
		});
		const manifest = JSON.parse(
			await readFile(join(output, "manifest.json"), "utf8"),
		);
		expect(manifest.stores).toEqual(["postgres", "LOGS_DB"]);
		expect(manifest.files[0]).toMatchObject({
			table: "audit_events",
			source: "postgres",
			rows: 1,
			from: "2026-01-02T00:00:00.123Z",
		});
		expect(manifest.ledger.selectedRecords).toBe(3);
		expect(manifest.ledger.contextRecords).toBe(2);
		expect(manifest.ledger.duplicateRecords).toBe(2);
		expect(manifest.ledger.standalone).toHaveLength(2);
		expect(manifest.ledger.unsigned).toHaveLength(1);
		expect(manifest.ledger.conflictingSequences).toEqual([2]);
		expect(manifest.ledger.missingPredecessors).toHaveLength(1);
		expect(manifest.ledger.missingDays).toContain("2026-01-02");
		expect(
			manifest.files.some((file: { source: string }) =>
				file.source.includes("org_other"),
			),
		).toBe(false);
		const keysPath = join(root, "keys.json");
		await writeFile(keysPath, JSON.stringify(keys));
		const verified = Bun.spawnSync([
			"python3",
			join(output, "verify.py"),
			output,
			"--sha256",
			receipt.manifestSha256,
			"--keys",
			keysPath,
		]);
		expect(verified.exitCode, verified.stderr.toString()).toBe(0);
		expect(
			JSON.parse(verified.stdout.toString()).ledger.keyFingerprints,
		).toEqual([key.fingerprint]);
		const foreignRecords = records.map((row) => ({
			...row,
			organizationId: "org_other",
		}));
		const foreign = await sealRun({
			organizationId: "org_other",
			records: foreignRecords,
			previousChainHash: null,
			previousCheckpointDigest: null,
			sealedAt: bundle.writtenAt,
			signer: { privateKey: key.privateKey, keyId: key.fingerprint },
		});
		await rehearseTenantExit({
			root,
			history: output,
			keysPath,
			bundleKey,
			foreignBundle: {
				...bundle,
				checkpoint: foreign.checkpoint,
				records: foreignRecords.map((row, i) => ({
					...row,
					...foreign.seals[i],
				})),
			},
		});
		const collected = await collectLedger(api, organization, from, to);
		await expect(
			verifyLedger(collected, organization, from, to, {}),
		).rejects.toThrow("verification failed");
		const changed = structuredClone(bundle);
		changed.records[1]!.id = "tampered";
		objects.set(bundleKey, new TextEncoder().encode(JSON.stringify(changed)));
		await expect(collectLedger(api, organization, from, to)).rejects.toThrow(
			"Missing or changed",
		);
		objects.set(bundleKey, bytes);
		objects.set(
			`change-record-evidence/v1/${organization}/wrong-tenant.json`,
			new TextEncoder().encode(
				JSON.stringify({
					...bundle,
					checkpoint: { ...bundle.checkpoint, organizationId: "org_other" },
				}),
			),
		);
		await expect(collectLedger(api, organization, from, to)).rejects.toThrow(
			"tenant",
		);
	} finally {
		logs.db.close();
	}
}, 20_000);

async function rehearseTenantExit(input: {
	root: string;
	history: string;
	keysPath: string;
	bundleKey: string;
	foreignBundle: unknown;
}) {
	const { root, history, keysPath, bundleKey } = input;
	const tediId = "11111111-1111-4111-8111-111111111111";
	const source = join(root, "source");
	const tedi = join(root, "tedi.bundle");
	const blueprint = join(root, "blueprint.json");
	const pack = join(root, "exit");
	const run = (...args: string[]) => {
		const result = Bun.spawnSync(args);
		expect(result.exitCode, `${args.join(" ")}\n${result.stderr}`).toBe(0);
		return result.stdout.toString();
	};
	run("git", "init", "--quiet", "-b", "portable-export", source);
	await mkdir(join(source, ".tedix-portable"));
	await writeFile(
		join(source, ".tedix-portable", "manifest.json"),
		JSON.stringify({
			format: "tedix-tedi-git-bundle",
			version: 1,
			sourceTediId: tediId,
		}),
	);
	await writeFile(join(source, "SOUL.md"), "Pilot tedi data\n");
	run("git", "-C", source, "add", ".");
	run(
		"git",
		"-C",
		source,
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.com",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"--quiet",
		"-m",
		"Portable snapshot",
	);
	run("git", "-C", source, "bundle", "create", tedi, "--all");
	const blueprintData = JSON.stringify({
		envelopeVersion: 1,
		source: { organizationId: organization },
		definition: { name: "Pilot blueprint" },
	});
	await writeFile(blueprint, blueprintData);

	const command = [
		"python3",
		new URL("./tenant-exit.py", import.meta.url).pathname,
	];
	const ledgerVerifier = join(root, "reviewed-verify-ledger.js");
	const build = await Bun.build({
		entrypoints: [
			new URL("./verify-history-ledger.ts", import.meta.url).pathname,
		],
		target: "bun",
	});
	expect(build.success).toBe(true);
	await Bun.write(ledgerVerifier, build.outputs[0]!);
	const trust = [
		"--organization",
		organization,
		"--keys",
		keysPath,
		"--ledger-verifier",
		ledgerVerifier,
	];
	const historyManifestPath = join(history, "manifest.json");
	const historyManifest = JSON.parse(
		await readFile(historyManifestPath, "utf8"),
	);
	const bundledVerifier = historyManifest.files.find(
		(entry: { path: string }) => entry.path === "verify-ledger.js",
	);
	const inertVerifier = Buffer.from(
		'throw new Error("Ran the archive verifier");\n',
	);
	bundledVerifier.sha256 = sha256(inertVerifier);
	bundledVerifier.bytes = inertVerifier.length;
	await writeFile(join(history, bundledVerifier.path), inertVerifier);
	const historyManifestBytes = Buffer.from(JSON.stringify(historyManifest));
	await writeFile(historyManifestPath, historyManifestBytes);
	const { manifestSha256 } = JSON.parse(
		run(
			...command,
			"assemble",
			...trust,
			"--tedi-id",
			tediId,
			"--tedi",
			tedi,
			"--blueprint",
			blueprint,
			"--history",
			history,
			"--history-sha256",
			sha256(historyManifestBytes),
			"--output",
			pack,
		),
	);
	const restoreArgs = (bundle: string, digest: string, destination: string) => [
		...command,
		"restore",
		bundle,
		...trust,
		"--sha256",
		digest,
		"--output",
		destination,
	];
	const restored = join(root, "restored");
	run(...restoreArgs(pack, manifestSha256, restored));
	expect(
		run("git", "-C", join(restored, "tedi.git"), "show", "HEAD:SOUL.md"),
	).toBe("Pilot tedi data\n");
	expect(await readFile(join(restored, "blueprint.json"), "utf8")).toBe(
		blueprintData,
	);
	expect(
		await readFile(join(restored, "history", "manifest.json"), "utf8"),
	).toBe(await readFile(join(history, "manifest.json"), "utf8"));
	expect(await Bun.file(join(pack, "keys.json")).exists()).toBe(false);

	for (const change of ["tampered", "missing", "mixed-tenant"] as const) {
		const trial = join(root, change);
		await cp(pack, trial, { recursive: true });
		const exitPath = join(trial, "exit.json");
		const historyPath = join(trial, "history", "manifest.json");
		const exit = JSON.parse(await readFile(exitPath, "utf8"));
		const inventory = JSON.parse(await readFile(historyPath, "utf8"));
		const entry = inventory.files.find(
			(file: { source: string }) => file.source === bundleKey,
		);
		const ledgerPath = join(trial, "history", entry.path);
		const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
		if (change === "tampered") ledger.records[1].id = "changed";
		if (change === "missing") ledger.records.pop();

		// Refresh transport digests so each case reaches the signed-history checks.
		const bytes = Buffer.from(
			JSON.stringify(change === "mixed-tenant" ? input.foreignBundle : ledger),
		);
		entry.sha256 = sha256(bytes);
		entry.bytes = bytes.length;
		await writeFile(ledgerPath, bytes);
		const inventoryBytes = Buffer.from(JSON.stringify(inventory));
		exit.sha256["history/manifest.json"] = sha256(inventoryBytes);
		await writeFile(historyPath, inventoryBytes);
		const exitBytes = Buffer.from(JSON.stringify(exit));
		await writeFile(exitPath, exitBytes);

		const failed = join(root, `failed-${change}`);
		const result = Bun.spawnSync(restoreArgs(trial, sha256(exitBytes), failed));
		expect(result.exitCode, change).toBe(1);
		expect(result.stderr.toString()).toContain(
			change === "mixed-tenant"
				? "Ledger tenant mismatch"
				: "Ledger signature/content verification failed",
		);
		expect(await Bun.file(join(failed, "exit.json")).exists()).toBe(false);
	}
}

test("archive listing rejects a repeated continuation token", async () => {
	const stalled = {
		list: async () => ({ isTruncated: true, nextContinuationToken: "same" }),
	};
	await expect(async () => {
		for await (const _key of archiveKeys(
			stalled,
			"d1-archive/v1/audit_events/org_example/",
		)) {
			/* consume */
		}
	}).toThrow("did not advance");
});

test("an upload failure leaves the partial export without a manifest", async () => {
	const { api, objects } = bucket();
	const logs = store();
	const root = await mkdtemp(join(tmpdir(), "history-failure-"));
	roots.push(root);
	const output = join(root, "pack");
	try {
		await expect(
			exportHistory({
				organization,
				from,
				to,
				output,
				main: postgres(),
				logs: [{ binding: "LOGS_DB", read: logs.read }],
				bucket: {
					...api,
					put: async (key, bytes) => {
						if (key.endsWith("/verify.py")) throw new Error("Upload denied");
						await api.put(key, bytes);
					},
				},
				verifier: new Uint8Array(),
			}),
		).rejects.toThrow("Upload denied");
		expect(await Bun.file(join(output, "manifest.json")).exists()).toBe(false);
		expect(
			[...objects.keys()].some((key) => key.endsWith("manifest.json")),
		).toBe(false);
	} finally {
		logs.db.close();
	}
});
