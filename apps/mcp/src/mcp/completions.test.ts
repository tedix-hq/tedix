import { describe, expect, it } from "vite-plus/test";
import { buildAggregateCompletionHandler } from "./completions";

function complete(slugCount: number, value: string) {
	const handler = buildAggregateCompletionHandler({
		aggregateTedis: Array.from({ length: slugCount }, (_, i) => ({
			slug: `tedi-${i}`,
		})),
		env: {} as CloudflareEnv,
	});
	return handler({
		ref: { type: "ref/prompt", name: "x" },
		argument: { name: "slug", value },
	} as Parameters<typeof handler>[0]);
}

describe("completion truncation", () => {
	it("reports total and hasMore when matches exceed the cap", async () => {
		const result = await complete(60, "tedi");
		expect(result.values).toHaveLength(50);
		expect(result.total).toBe(60);
		expect(result.hasMore).toBe(true);
	});

	it("omits hasMore when every match fits", async () => {
		const result = await complete(3, "tedi");
		expect(result.values).toHaveLength(3);
		expect(result.hasMore).toBeUndefined();
	});
});
