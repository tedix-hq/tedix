import {
	DAY_MANIFEST_FORMAT,
	EVIDENCE_BUNDLE_FORMAT,
	type DayManifest,
} from "@tedix/agent-governance/evidence";
import {
	digest,
	evidencePrefix,
	type HistoryBucket,
	objectKeys,
} from "./history-bucket";
import type { LedgerObject } from "./history-ledger";
import { inRange } from "./history-range";

/** Scan by record time, not sealing day: historical records can be sealed later. */
export async function collectLedger(
	bucket: HistoryBucket,
	organization: string,
	from: string,
	to: string,
) {
	const prefix = evidencePrefix(organization);
	const bundles = new Map<string, Uint8Array>();
	const days: { key: string; bytes: Uint8Array; value: DayManifest }[] = [];
	for await (const key of objectKeys(bucket, prefix)) {
		const bytes = await bucket.get(key);
		const value = JSON.parse(new TextDecoder().decode(bytes));
		if (key.startsWith(prefix + "days/")) {
			if (
				value.format !== DAY_MANIFEST_FORMAT ||
				value.organizationId !== organization ||
				key !== `${prefix}days/${value.day}.json`
			)
				throw new Error("Invalid ledger day manifest");
			days.push({ key, bytes, value });
		} else {
			if (
				value.format !== EVIDENCE_BUNDLE_FORMAT ||
				value.checkpoint.organizationId !== organization
			)
				throw new Error("Ledger tenant or format mismatch");
			if (
				value.records.some((row: Record<string, unknown>) =>
					inRange(row.recordedAt, from, to),
				) ||
				inRange(value.checkpoint.sealedAt, from, to)
			)
				bundles.set(key, bytes);
		}
	}
	const selected = new Set(bundles.keys());
	const objects: LedgerObject[] = [];
	for (const day of days) {
		if (
			!inRange(
				`${day.value.day}T00:00:00Z`,
				from.slice(0, 10) + "T00:00:00.000Z",
				to,
			) &&
			!day.value.checkpoints.some((cp) => selected.has(cp.bundleKey))
		)
			continue;
		objects.push({ key: day.key, bytes: day.bytes });
		for (const cp of day.value.checkpoints) {
			if (
				!cp.bundleKey.startsWith(prefix) ||
				cp.bundleKey.startsWith(prefix + "days/")
			)
				throw new Error("Ledger bundle tenant prefix mismatch");
			let bundle = bundles.get(cp.bundleKey);
			if (!bundle) {
				bundle = await bucket.get(cp.bundleKey);
				bundles.set(cp.bundleKey, bundle);
			}
			if (digest(bundle) !== cp.bundleSha256)
				throw new Error("Missing or changed ledger bundle");
			selected.add(cp.bundleKey);
		}
	}
	for (const key of selected) objects.push({ key, bytes: bundles.get(key)! });
	return objects;
}
