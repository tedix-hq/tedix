import { formatUsd } from "@/lib/format";
import { expect, it } from "vite-plus/test";
import { queryReading, readingDetail, rollupReading } from "./cost-reading";

it("never renders a nonzero amount as all zeros", () => {
	expect(formatUsd(0.0007)).toBe("$0.0007");
	expect(formatUsd(0.00004)).toBe("<$0.0001");
	expect(formatUsd(0)).toBe("$0.00");
});

it("reports tokens without a price as unpriced, never as zero", () => {
	expect(
		rollupReading({
			rowCount: 1,
			costUsd: 0,
			totalTokens: 400,
			quarantinedCostUsd: 0,
			quarantinedTokens: 0,
			quarantinedRowCount: 0,
			provenance: "unknown",
		}),
	).toEqual({ kind: "unpriced", tokens: 400 });
});

it("shows a friendly fallback for malformed cost query responses", () => {
	const reading = queryReading({
		isPending: false,
		isError: true,
		error: {
			name: "MalformedResponseError",
			message: "<html>Internal proxy response</html>",
		},
	});

	expect(reading && readingDetail(reading)).toContain(
		"The cost read failed: the request failed.",
	);
});
