import { expect, it, vi } from "vite-plus/test";
import { getSharedTransportMetrics } from "./capn-measurement";

it("summarizes independent latency measurements without double-counting deltas", () => {
	const clock = vi.spyOn(Date, "now").mockReturnValue(0);
	try {
		const metrics = getSharedTransportMetrics(true, {})!;
		expect(metrics.summary().capn.firstToken).toEqual({
			count: 0,
			meanMs: null,
			maxMs: null,
			lastMs: null,
		});

		metrics.markEnqueued("capn", "first");
		clock.mockReturnValue(4);
		metrics.markVisible("capn", "first");
		clock.mockReturnValue(12);
		metrics.markFirstAssistantDelta("capn", "first");
		clock.mockReturnValue(20);
		metrics.markFirstAssistantDelta("capn", "first");
		metrics.markEnqueued("capn", "second");
		clock.mockReturnValue(26);
		metrics.markFirstAssistantDelta("capn", "second");

		metrics.markDisconnected("capn");
		clock.mockReturnValue(40);
		metrics.markReconnected("capn");

		expect(metrics.summary().capn).toMatchObject({
			firstToken: { count: 2, meanMs: 9, maxMs: 12, lastMs: 6 },
			sendToVisible: { count: 1, meanMs: 4, maxMs: 4, lastMs: 4 },
			reconnectRecovery: { count: 1, meanMs: 14, maxMs: 14, lastMs: 14 },
		});
	} finally {
		clock.mockRestore();
	}
});

it("counts wire gaps per stream and clears gaps when missing offsets arrive", () => {
	const metrics = getSharedTransportMetrics(true, {})!;
	metrics.recordWireOffset("capn", "first", 4);
	metrics.recordWireOffset("capn", "first", 6);
	metrics.recordWireOffset("capn", "first", 6);
	metrics.recordWireOffset("capn", "second", 5);
	expect(metrics.summary().capn).toMatchObject({
		wireDuplicateOffsets: 1,
		wireMissingOffsets: 1,
	});

	metrics.recordWireOffset("capn", "first", 5);
	expect(metrics.summary().capn).toMatchObject({
		wireDuplicateOffsets: 1,
		wireMissingOffsets: 0,
	});
});
