import { expect, it } from "vite-plus/test";
import { decideTrustedRecipientSend } from "./email-trusted-recipients";

it("never authorizes email through wildcard or domain entries", () => {
	const tediId = "sender";
	const wildcard = "*@mail.example.com";
	const trusted = [wildcard, "@mail.example.com", "mail.example.com", "*"].map(
		(address) => ({ tediId, address }),
	);

	for (const recipient of ["partner@mail.example.com", wildcard]) {
		const decision = decideTrustedRecipientSend({
			senderTediId: tediId,
			actingTediId: tediId,
			recipients: { to: [recipient] },
			trusted,
		});
		expect(decision.trusted, recipient).toBe(false);
	}
});
