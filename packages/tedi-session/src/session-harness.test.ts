/**
 * Guard against cross-conversation context bleed in `selectSessionContext`.
 * Run: `bun run src/session-harness.test.ts`.
 */
import assert from "node:assert/strict";
import { selectSessionContext, type TediSessionTurn } from "./session-harness";

const turns: TediSessionTurn[] = [
	{
		role: "user",
		content: "ALPHA marker for chat A",
		sessionKey: "chat:A",
		ts: 1,
	},
	{ role: "assistant", content: "ack A", sessionKey: "chat:A", ts: 2 },
	{
		role: "user",
		content: "BRAVO marker for chat B",
		sessionKey: "chat:B",
		ts: 3,
	},
	{ role: "assistant", content: "ack B", sessionKey: "chat:B", ts: 4 },
];

assert.deepEqual(
	selectSessionContext(turns, "chat:B").map((m) => m.content),
	["BRAVO marker for chat B", "ack B"],
	"chat B must not see chat A's turns",
);

console.log("session-harness.test.ts: all assertions passed");
