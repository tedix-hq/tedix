import { describe, expect, it } from "vite-plus/test";
import { classifyBillingMeteringFreshness } from "./billing-metering-health";

const NOW = Date.parse("2026-08-20T04:00:00.000Z");

describe("billing metering freshness", () => {
	it("fires when admitted inference is more than 30 minutes ahead of the ledger", () => {
		expect(
			classifyBillingMeteringFreshness(
				{
					maxReservationAt: "2026-08-20T03:20:00.000Z",
					maxGatewaySnapshotAt: "2026-08-20T03:00:00.000Z",
				},
				NOW,
			),
		).toMatchObject({ status: "firing", lagMinutes: 40 });
	});

	it("is healthy once the gateway ledger catches the reservation", () => {
		expect(
			classifyBillingMeteringFreshness(
				{
					maxReservationAt: "2026-08-20T03:20:00.000Z",
					maxGatewaySnapshotAt: "2026-08-20T03:20:01.000Z",
				},
				NOW,
			),
		).toEqual({ status: "healthy" });
	});
});
