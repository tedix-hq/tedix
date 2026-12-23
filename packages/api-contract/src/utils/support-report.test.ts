import { describe, expect, it } from "vite-plus/test";
import {
	redactSupportReport,
	supportObjectId,
	supportPayloadDigest,
} from "./support-report";
import { SupportReportSchema } from "../schemas/support";
describe("support payload preview", () => {
	it("keeps credentials out of the preview and preserves its digest on resubmission", async () => {
		const syntheticToken = ["ghp", "synthetic".repeat(3)].join("_");
		const report = SupportReportSchema.parse({
			title: "Connection failure",
			expected: "Connect",
			actual: `Authorization: example-secret\n${syntheticToken} Bearer abc.def.ghi\nVisit https://user:pass@example.invalid/path?token=secret#private`,
			observedAt: "2026-10-17T10:00:00Z",
			origin: "agent",
		});
		const clean = redactSupportReport(report);
		expect(clean.actual).not.toMatch(/example-secret|synthetic|abc\.def\.ghi/);
		expect(clean.actual).toMatch(/Visit https:\/\/example\.invalid\/path$/);
		const digest = await supportPayloadDigest(clean);
		expect(digest).not.toBe(await supportPayloadDigest(report));
		expect(await supportPayloadDigest(redactSupportReport(clean))).toBe(digest);
	});
	it("reuses IDs on retry without sharing them across tenants", async () => {
		const id = await supportObjectId("tenant-a:key");
		expect(await supportObjectId("tenant-b:key")).not.toBe(id);
		expect(await supportObjectId("tenant-a:key")).toBe(id);
	});
});
