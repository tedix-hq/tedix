import { expect, it } from "vite-plus/test";
import { containsCardSecret } from "./card-secrets";
import { RecordLearningInteractionInputSchema } from "../schemas/learning-feedback";

it("refuses secrets in nested card comments and feedback metadata", () => {
	const metadata = {
		reaction: "comment",
		comment: { apiKey: "fictional".repeat(5) },
	};
	expect(containsCardSecret(metadata)).toBe(true);
	expect(
		RecordLearningInteractionInputSchema.safeParse({
			clientEventId: "comment",
			eventKind: "answered",
			scope: { kind: "personal" },
			surface: "decision_deck",
			metadata,
		}).success,
	).toBe(false);
});
