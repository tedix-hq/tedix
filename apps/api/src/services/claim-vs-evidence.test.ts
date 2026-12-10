import { describe, expect, it } from "vite-plus/test";

import { assessClaimVsEvidence } from "./claim-vs-evidence";

describe("assessClaimVsEvidence", () => {
	it("flags a completion claim backed only by a discovery call", () => {
		const verdict = assessClaimVsEvidence({
			finalAssistantMessage:
				"I'll create a weekly Monday cron job that fetches invoices. Setting it up now.",
			toolCalls: [
				{
					name: "tedix_mcp_code",
					codeArgument:
						'async () => {\n  const results = await discover.search("globex");\n  return results;\n}',
				},
			],
		});
		expect(verdict.overclaim).toBe(true);
		expect(verdict.mutatingEvidence).toBe(false);
	});

	it("does not flag a claim backed by a mutating call", () => {
		const verdict = assessClaimVsEvidence({
			finalAssistantMessage:
				"I have created the weekly cron job — it runs Mondays at 09:00.",
			toolCalls: [{ name: "cron" }],
		});
		expect(verdict.overclaim).toBe(false);
		expect(verdict.mutatingEvidence).toBe(true);
	});
});
