import assert from "node:assert/strict";
import { buildVoiceCallRecap } from "./voice-recap";

const recap = buildVoiceCallRecap({
	durationMs: 84000,
	transcript: [
		{ role: "user", content: "old transcript" },
		...Array.from({ length: 12 }, () => ({
			role: "user" as const,
			content: "x".repeat(500),
		})),
	],
});
assert.ok(
	recap.startsWith(
		"[Voice call] Live browser voice call ended (13 turns, 1:24).\n",
	),
);
const lines = recap.split("\n").slice(1);
assert.equal(lines.length, 12);
assert.ok(!recap.includes("old transcript"));
for (const line of lines) {
	assert.ok(line.length <= "- user: ".length + 200);
}
