import { describe, expect, it } from "vite-plus/test";
import { handoffDraft, handoffMarkdown, handoffText } from "./chat-handoff";

const ORIGIN = "https://acme.example.test";

describe("chat handoff", () => {
	it("keeps words and drops addresses and images the teammate may not see", () => {
		const text = handoffText(
			[
				"See [the forecast](/outputs/abc) and [Q3 [draft]](https://acme.example.test/outputs/def).",
				`![chart](/workspace/w/file/1) Raw ${ORIGIN}/chat?conversation=ws:1:2 here.`,
				"[ref]: /outputs/ghi",
				"Public [pricing](https://vendor.example.com/pricing).",
			].join("\n"),
			ORIGIN,
		);
		for (const secret of ["/outputs/", "/workspace/", "conversation=", ORIGIN])
			expect(text).not.toContain(secret);
		expect(text).toContain("See the forecast and Q3 [draft].");
		expect(text).toContain("[pricing](https://vendor.example.com/pricing)");
	});

	it("names the sender and quotes the whole handoff into the draft", () => {
		const markdown = handoffMarkdown(
			[{ author: "You", content: "Renewals slipped." }],
			"Maya Example",
			ORIGIN,
		);
		expect(markdown).toContain("## Maya Example\n\nRenewals slipped.");
		expect(handoffDraft("Handoff: Revenue", markdown, "/s/x")).toMatch(
			/^Continuing from “Handoff: Revenue”\n\(\[open the handoff\]\(\/s\/x\)\)\n\n> /,
		);
	});
});
