import { expect, it } from "vite-plus/test";
import { RecordLearningInteractionInputSchema } from "../schemas/learning-feedback";

it("rejects an API key nested in feedback metadata", () => {
	const result = RecordLearningInteractionInputSchema.safeParse({
		clientEventId: "comment",
		eventKind: "answered",
		scope: { kind: "personal" },
		surface: "decision_deck",
		metadata: { comment: { apiKey: "fictional".repeat(5) } },
	});
	expect(result.error?.issues).toContainEqual(
		expect.objectContaining({ path: ["metadata"], code: "custom" }),
	);
});
