import { describe, expect, it, vi } from "vite-plus/test";
import {
	emitSnapshotMetric,
	snapshotDataPoint,
} from "./snapshot-observability";

describe("snapshot observability", () => {
	it("uses a stable content-free Analytics Engine layout", () => {
		expect(
			snapshotDataPoint({
				operation: "restore",
				outcome: "success",
				reason: "none",
				durationMs: 42,
				ageMs: 900,
				retainedReference: 0,
			}),
		).toEqual({
			blobs: ["workstation_snapshot", "restore", "success", "none"],
			doubles: [42, 900, 0],
		});
	});

	it.each([
		["written", { writeDataPoint: () => undefined }],
		["unconfigured", undefined],
		[
			"failed",
			{
				writeDataPoint: () => {
					throw new Error("raw provider payload");
				},
			},
		],
	])("logs a %s metric write once and never throws", (metricWrite, dataset) => {
		const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
		expect(() =>
			emitSnapshotMetric(dataset, {
				operation: "create",
				outcome: "failure",
				reason: "provider_rejected",
				retainedReference: 0,
			}),
		).not.toThrow();
		// The whole event is pinned so no error text or data point can join it.
		expect(info.mock.calls).toEqual([
			[
				{
					component: "tedi.workstation.snapshot",
					event: "create.failure",
					reason: "provider_rejected",
					durationMs: 0,
					ageMs: 0,
					retainedReference: 0,
					metricWrite,
				},
			],
		]);
		info.mockRestore();
	});
});
