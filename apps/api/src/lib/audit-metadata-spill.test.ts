import { describe, expect, it } from "vite-plus/test";
import {
	AUDIT_METADATA_INLINE_BYTES,
	auditBodyKey,
	spillAuditMetadata,
	splitAuditMetadata,
} from "./audit-metadata-spill";

const KEY = auditBodyKey("org-fictional-lighthouse", "audit-1");

describe("splitAuditMetadata", () => {
	it("keeps short scalars and points at the body for the rest", () => {
		const metadata = {
			clientId: "client-1",
			executionId: "exec-1",
			durationMs: 12,
			result: "x".repeat(AUDIT_METADATA_INLINE_BYTES),
			arguments: { query: "y".repeat(300) },
			nothing: null,
		};
		const split = splitAuditMetadata(metadata, KEY);
		expect(split.body).toBe(JSON.stringify(metadata));
		expect(split.inline).toEqual({
			clientId: "client-1",
			executionId: "exec-1",
			durationMs: 12,
			nothing: null,
			_auditBody: {
				bodyKey: KEY,
				bodyBytes: new TextEncoder().encode(split.body ?? "").byteLength,
				bodyKeys: ["result", "arguments"],
			},
		});
	});

	it("bounds the whole inline row when 1,000 short scalars spill", () => {
		const metadata = Object.fromEntries(
			Array.from({ length: 1_000 }, (_, index) => [`鍵"\n${index}`, "é"]),
		);
		const { inline, body } = splitAuditMetadata(metadata, KEY);

		expect(
			new TextEncoder().encode(JSON.stringify(inline)).byteLength,
		).toBeLessThanOrEqual(AUDIT_METADATA_INLINE_BYTES);
		expect(inline['鍵"\n0']).toBe("é");
		expect(inline['鍵"\n999']).toBeUndefined();
		expect(body).toBe(JSON.stringify(metadata));
	});

	it("preserves caller fields with pointer names", () => {
		const metadata = {
			bodyKey: "caller key",
			bodyBytes: 42,
			bodyKeys: "caller keys",
			_auditBody: "caller namespace",
			result: "x".repeat(AUDIT_METADATA_INLINE_BYTES),
		};
		const { inline, body } = splitAuditMetadata(metadata, KEY);

		expect(inline).toMatchObject({
			bodyKey: metadata.bodyKey,
			bodyBytes: metadata.bodyBytes,
			bodyKeys: metadata.bodyKeys,
			_auditBody: { bodyKey: KEY, bodyKeys: ["_auditBody", "result"] },
		});
		expect(body).toBe(JSON.stringify(metadata));
	});
});

describe("spillAuditMetadata", () => {
	const large = { clientId: "client-1", result: "x".repeat(5000) };

	it("writes the body before returning the pointer row", async () => {
		const objects = new Map<string, string>();
		const bucket = {
			put: async (key: string, value: string) => {
				objects.set(key, value);
			},
		} as unknown as R2Bucket;
		const stored = await spillAuditMetadata(large, {
			bucket,
			organizationId: "org-fictional-lighthouse",
			auditId: "audit-1",
		});
		expect(stored).toMatchObject({ _auditBody: { bodyKey: KEY } });
		expect(stored.result).toBeUndefined();
		expect(objects.get(KEY)).toBe(JSON.stringify(large));
	});

	it("stores inline without a bucket or when the write fails", async () => {
		expect(
			await spillAuditMetadata(large, {
				organizationId: "org-fictional-lighthouse",
				auditId: "audit-1",
			}),
		).toBe(large);
		expect(
			await spillAuditMetadata(large, {
				bucket: {
					put: async () => {
						throw new Error("unavailable");
					},
				} as unknown as R2Bucket,
				organizationId: "org-fictional-lighthouse",
				auditId: "audit-1",
			}),
		).toBe(large);
	});
});
