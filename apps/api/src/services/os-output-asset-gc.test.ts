import { describe, expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import { outputRevisionBodyKey } from "./os-output-revision-body-store";
import { sweepDeletedOrganizationOutputAssets } from "./os-output-asset-gc";

const NOW = new Date("2026-11-04T12:00:00Z");
const hash = (n: number) => n.toString(16).padStart(64, "0");
async function fixture() {
	const { db, engine } = await migratedCoreFixture();
	await seedCoreOrganizations(db, "org-a", "org-b");
	const objects = new Map<string, { key: string; uploaded: Date }>();
	const add = (org: string, n: number, ageHours = 25) => {
		const key = outputRevisionBodyKey(org, hash(n));
		objects.set(key, {
			key,
			uploaded: new Date(NOW.getTime() - ageHours * 3_600_000),
		});
		return key;
	};
	const bucket = {
		list: vi.fn(async ({ prefix, cursor, delimiter }: R2ListOptions) => {
			const matching = [...objects.values()]
				.filter((o) => o.key.startsWith(prefix ?? ""))
				.sort((a, b) => a.key.localeCompare(b.key));
			if (delimiter)
				return {
					objects: [],
					delimitedPrefixes: [
						...new Set(
							matching.map((o) =>
								o.key.slice(0, o.key.indexOf("/", (prefix ?? "").length) + 1),
							),
						),
					],
					truncated: false,
				};
			// Small pages exercise cursor handling even when the requested limit is larger.
			const remaining = matching.filter((o) => !cursor || o.key > cursor);
			const page = remaining.slice(0, 2);
			return {
				objects: page,
				delimitedPrefixes: [],
				truncated: remaining.length > 2,
				cursor: page.at(-1)?.key,
			};
		}),
		head: vi.fn(async (key: string) => objects.get(key) ?? null),
		delete: vi.fn(async (keys: string | string[]) => {
			for (const key of [keys].flat()) objects.delete(key);
		}),
	};
	const input = {
		db,
		bucket: bucket as unknown as R2Bucket,
		now: NOW,
		organizationId: "org-a",
		dryRun: false,
	};
	return { engine, objects, add, bucket, input };
}

describe("output asset garbage collection", () => {
	it("keeps all revision bodies while cleaning only a deleted organization's assets", async () => {
		const f = await fixture();
		const old = f.add("org-a", 1);
		const fresh = f.add("org-a", 2, 0);
		const other = f.add("org-b", 1);
		await f.engine.exec(
			`UPDATE organizations SET metadata='{"retiredAt":"2026-11-01"}' WHERE id='org-b'; DELETE FROM organizations WHERE id='org-a';`,
		);
		// Images stored with files: only the deleted organization's go.
		const image = (org: string) => {
			const key = `os-output-assets/v1/${org}/out-1/${hash(9)}`;
			f.objects.set(key, { key, uploaded: NOW });
			return key;
		};
		const orphanImage = image("org-a");
		const keptImage = image("org-b");
		expect(await sweepDeletedOrganizationOutputAssets(f.input)).toBe(1);
		expect(f.objects.has(orphanImage)).toBe(false);
		expect(f.objects.has(keptImage)).toBe(true);
		expect(f.objects.has(old)).toBe(true);
		expect(f.objects.has(fresh)).toBe(true);
		expect(f.objects.has(other)).toBe(true);
		expect(
			f.bucket.list.mock.calls.every(([options]) =>
				options.prefix?.startsWith("os-output-assets/v1/"),
			),
		).toBe(true);
	});
});
