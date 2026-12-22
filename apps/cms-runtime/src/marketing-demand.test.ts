import { describe, expect, it } from "vite-plus/test";
import {
	demandSourceIntentId,
	isSyntheticDemand,
	parseDemandIntake,
} from "./marketing-demand";

describe("demand intake", () => {
	const buyer = {
		email: "buyer@example.com",
		process: "Reconcile weekly supplier exceptions",
		currentOwner: "Operations lead",
		systems: "Email, ERP",
	};

	it("requires buyer context and consent", () => {
		expect(parseDemandIntake({ email: buyer.email, consent: true }).ok).toBe(
			false,
		);
		expect(parseDemandIntake({ ...buyer, consent: false }).ok).toBe(false);
	});

	it("normalizes buyer fields and preserves attribution", () => {
		expect(
			parseDemandIntake({
				email: " BUYER@EXAMPLE.COM ",
				process: " Reconcile weekly supplier exceptions ",
				currentOwner: " Operations lead ",
				systems: " Email, ERP ",
				consent: true,
				utmSource: " linkedin ",
				utmCampaign: " durable-workers ",
			}),
		).toMatchObject({
			ok: true,
			data: {
				...buyer,
				consent: true,
				website: "",
				utmSource: "linkedin",
				utmCampaign: "durable-workers",
			},
		});
	});

	it("uses stable idempotency without exposing the email", async () => {
		const first = await demandSourceIntentId(
			"Buyer@Example.com",
			"Reconcile weekly supplier exceptions",
		);
		const replay = await demandSourceIntentId(
			" buyer@example.com ",
			" reconcile weekly supplier exceptions ",
		);
		expect(first).toBe(replay);
		expect(first).toMatch(/^landing-demand:[a-f0-9]{64}$/);
	});

	it("marks reserved validation traffic", () => {
		expect(isSyntheticDemand("codex@example.invalid")).toBe(true);
		expect(isSyntheticDemand("buyer@example.com")).toBe(false);
	});
});
