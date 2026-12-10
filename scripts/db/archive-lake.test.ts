import { expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { decodeParquet } from "@tedix/db/utils/parquet";
import { exportArchiveLake } from "./archive-lake";
import { sha256 } from "./history-export";

test("archive lake reconciles UTC partitions and publishes receipts only after verified writes", async () => {
	const rows = [
		{
			id: "first",
			__rowid: 42,
			organization_id: "org-a",
			action: "read",
			timestamp: 1767311999,
		},
		{
			id: "last",
			__rowid: 18,
			organization_id: "org-a",
			action: "write",
			timestamp: 1767312000,
		},
	];
	const input = gzipSync(
		`${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
	);
	const inputSha = sha256(input);
	const key = `d1-archive/v1/audit_events/org-a/2026-01-01/first-last-${inputSha}.ndjson.gz`;
	const stored = new Map<string, Uint8Array>();
	let sourceReads = 0;
	let corrupt = true;
	const source = {
		list: async ({ prefix }: { prefix: string }) => ({
			contents: key.startsWith(prefix) ? [{ key }] : [],
		}),
		get: async () => {
			sourceReads++;
			return input;
		},
	};
	const destination = {
		list: async () => ({ contents: [] }),
		readJson: async (key: string) => {
			const body = stored.get(key);
			return body ? JSON.parse(new TextDecoder().decode(body)) : null;
		},
		get: async (key: string) => (corrupt ? new Uint8Array() : stored.get(key)!),
		put: async (key: string, value: Uint8Array) => {
			stored.set(key, value);
		},
	};
	await expect(exportArchiveLake(source, destination)).rejects.toThrow(
		"read-back digest mismatch",
	);
	expect([...stored.keys()].filter((key) => key.endsWith(".json"))).toEqual([]);

	corrupt = false;
	const totals = await exportArchiveLake(source, destination);
	const audit = totals.find(({ table }) => table === "audit_events")!;
	expect(audit).toMatchObject({
		table: "audit_events",
		sourceObjects: 1,
		days: [
			{
				day: "2026-01-01",
				store: "d1-archive",
				archiveRows: 1,
				parquetRows: 1,
			},
			{
				day: "2026-01-02",
				store: "d1-archive",
				archiveRows: 1,
				parquetRows: 1,
			},
		],
	});
	const files = [...stored].filter(([key]) => key.endsWith(".parquet"));
	expect(
		files.map(([, bytes]) =>
			decodeParquet(bytes).rows.map((row) => row.__rowid),
		),
	).toEqual([[42], [18]]);
	const receiptKey = [...stored.keys()].find((key) => key.endsWith(".json"))!;
	const receipt = await destination.readJson(receiptKey);
	expect(receipt.sourceSha256).toBe(inputSha);
	expect(audit.files).toEqual(
		receipt.partitions.map((part: object) => ({
			...part,
			store: "d1-archive",
		})),
	);
	expect(
		receipt.partitions.map((part: { minRowid: number; maxRowid: number }) => [
			part.minRowid,
			part.maxRowid,
		]),
	).toEqual([
		[42, 42],
		[18, 18],
	]);
	expect(await exportArchiveLake(source, destination)).toEqual(totals);
	expect(sourceReads).toBe(2);
});
