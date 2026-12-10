import assert from "node:assert/strict";
import { buildVoiceCallRecap } from "./voice-recap";

const recap = buildVoiceCallRecap({
	transcript: [
		{ role: "user", content: "old transcript" },
		...Array.from({ length: 12 }, () => ({
			role: "user" as const,
			content: "x".repeat(500),
		})),
	],
});
const lines = recap.split("\n").slice(1);
assert.equal(lines.length, 12);
assert.ok(!recap.includes("old transcript"));
for (const line of lines) {
	assert.ok(line.length <= "- user: ".length + 200);
}
