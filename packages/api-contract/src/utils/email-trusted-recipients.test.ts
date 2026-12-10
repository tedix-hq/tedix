import { describe, expect, it } from "vite-plus/test";
import { decideTrustedRecipientSend } from "./email-trusted-recipients";

const TEDI = "tedi-reddit-operator";
const PARTNER = "partner-agent@mail.example.com";
const trusted = [{ tediId: TEDI, address: PARTNER, revokedAt: null }];

function decide(
	recipients: Parameters<typeof decideTrustedRecipientSend>[0]["recipients"],
	overrides: Partial<Parameters<typeof decideTrustedRecipientSend>[0]> = {},
) {
	return decideTrustedRecipientSend({
		senderTediId: TEDI,
		actingTediId: TEDI,
		recipients,
		trusted,
		...overrides,
	});
}

describe("decideTrustedRecipientSend", () => {
	it("never treats wildcard or domain entries as a match", () => {
		for (const address of [
			"*@mail.example.com",
			"@mail.example.com",
			"mail.example.com",
			"*",
		]) {
			expect(
				decide({ to: [PARTNER] }, { trusted: [{ tediId: TEDI, address }] })
					.trusted,
			).toBe(false);
		}
		expect(
			decide(
				{ to: ["*@mail.example.com"] },
				{ trusted: [{ tediId: TEDI, address: "*@mail.example.com" }] },
			),
		).toEqual(
			expect.objectContaining({ trusted: false, reason: "invalid recipient" }),
		);
	});
});
