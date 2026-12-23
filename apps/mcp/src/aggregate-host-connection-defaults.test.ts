import { expect, it } from "vite-plus/test";
import { applyHostConnectionDefaultsToAggregateEntries } from "./aggregate-host-defaults";
import { aggregateSurfaceCacheKey } from "./aggregate-surface-cache-key";

it("isolates aggregate snapshots for different host accounts", () => {
	const entries = [{ slug: "outlook" }];
	const host = {
		connectionProviderId: "microsoft",
		connectionInstanceId: "11111111-1111-4111-8111-111111111111",
	};
	const first = applyHostConnectionDefaultsToAggregateEntries(entries, host);
	const second = applyHostConnectionDefaultsToAggregateEntries(entries, {
		...host,
		connectionInstanceId: "22222222-2222-4222-8222-222222222222",
	});

	expect(first[0]?.connectionInstanceId).toBe(host.connectionInstanceId);
	expect(aggregateSurfaceCacheKey(first)).not.toBe(
		aggregateSurfaceCacheKey(second),
	);
});

it("keeps the entry's provider and scope without inheriting another provider's account", () => {
	const [entry] = applyHostConnectionDefaultsToAggregateEntries(
		[
			{
				slug: "mail",
				connectionProviderId: "microsoft",
				connectionScope: "user",
			},
		],
		{
			connectionProviderId: "google",
			connectionInstanceId: "11111111-1111-4111-8111-111111111111",
			connectionScope: "tenant",
		},
	);

	expect(entry).toMatchObject({
		connectionProviderId: "microsoft",
		connectionScope: "user",
	});
	expect(entry?.connectionInstanceId).toBeUndefined();
});
