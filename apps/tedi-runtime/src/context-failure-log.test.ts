import assert from "node:assert/strict";
import { composeCognitiveAddenda } from "./cognitive-addenda";
import { logTediSourceFailure } from "./context-failure-log";

const secret = "prompt, memory, skill and credential: private-value";
const failure = new Error(secret, { cause: new TypeError(secret) });
failure.name = `Untrusted ${secret}`;
const warnings: unknown[][] = [];
const originalWarn = console.warn;
const errors: unknown[][] = [];
const originalError = console.error;
console.warn = (...args: unknown[]) => warnings.push(args);
console.error = (...args: unknown[]) => errors.push(args);

try {
	logTediSourceFailure(
		"memory_recall",
		"query",
		new Error(`Query timed out: ${secret}`, { cause: failure }),
		"error",
	);
	const addenda = await composeCognitiveAddenda({
		sessionKey: "agent:main:main",
		sources: {
			directives: async () => "directives survive",
			brainDigest: async () => {
				throw failure;
			},
			skillGuidance: async () => "skill guidance survives",
			retrievedSkills: async () => "retrieved skill survives",
		},
		onComposition: () => {},
	});
	assert.equal(
		addenda,
		"directives survive\n\nskill guidance survives\n\nretrieved skill survives",
	);
	assert.deepEqual(warnings, [
		[
			{
				component: "tedi-runtime-context",
				event: "tedi.context.addendum_failed",
				block: "brainDigest",
				exception: { type: "UnknownThrown", cause: { type: "TypeError" } },
			},
		],
	]);
	assert.deepEqual(errors, [
		[
			{
				component: "tedi-runtime-context",
				event: "tedi.context.source_failed",
				source: "memory_recall",
				operation: "query",
				exception: {
					type: "Error",
					cause: { type: "UnknownThrown", cause: { type: "TypeError" } },
				},
				messageClass: ["timed out"],
			},
		],
	]);
} finally {
	console.warn = originalWarn;
	console.error = originalError;
}
