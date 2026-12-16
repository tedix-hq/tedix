import { AgentTurnDefaultsSchema } from "@tedix/api-contract/schemas/agent-turn-defaults";
import { expect, it, vi } from "vite-plus/test";
import { runDistillModel } from "../../services/lesson-distiller";
import testDefaults from "./agent-turn-triage.test-fixture";
import { decideAgentTurnAttention } from "./agent-turn-attention";

vi.mock("../../services/lesson-distiller", () => ({
	runDistillModel: vi.fn(async () => "Review the plan"),
}));

it("puts agent text with $ patterns literally inside the untrusted fence", async () => {
	const text = "Which one? Don't use $' or $& or $$ here";
	await decideAgentTurnAttention(
		{} as never,
		{
			prompt: text,
			metadata: { triage: { status: "ok", labels: { asks_user: 0.9 } } },
		},
		AgentTurnDefaultsSchema.parse(testDefaults),
	);
	const prompt = vi.mocked(runDistillModel).mock.calls[0]?.[1];
	expect(prompt).toBe(
		`Describe what the user must do: <<<external_agent_turn>>>\n${text}\n<<<end_external_agent_turn>>>`,
	);
});
