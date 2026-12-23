import assert from "node:assert/strict";
import * as markers from "./runtime-latency-markers";

const extras = {
	prompt: "SYNTHETIC_FORBIDDEN_PROMPT",
	toolResult: "SYNTHETIC_FORBIDDEN_TOOL_RESULT",
	token: "SYNTHETIC_FORBIDDEN_TOKEN",
	_tr: "SYNTHETIC_FORGED_DISCRIMINATOR",
};

function markerCase<T extends object>(
	name: keyof typeof markers,
	marker: (input: T) => void,
	input: T,
	discriminator: string,
) {
	return {
		name,
		check: () => {
			const lines: string[] = [];
			const originalLog = console.log;
			const capture = (line: string) => lines.push(line);
			console.log = capture;
			const expected = { _tr: discriminator, ...input };
			const assertLine = (value: object) => {
				assert.equal(lines.length, 1);
				const line = lines.pop()!;
				assert.deepEqual(JSON.parse(line), value);
				for (const forbidden of Object.values(extras)) {
					assert.equal(line.includes(forbidden), false);
				}
			};
			try {
				marker(input);
				assertLine(expected);
				marker({ ...input, ...extras });
				assertLine(expected);

				const field = Object.keys(input)[0]!;
				const throwingGetter = { ...input };
				Object.defineProperty(throwingGetter, field, {
					get: () => {
						throw new Error("declared getter failed");
					},
				});
				const circular: { self?: unknown } = {};
				circular.self = circular;
				const unserializable = { ...input, [field]: circular };
				for (const hostile of [throwingGetter, unserializable]) {
					assert.doesNotThrow(() => marker(hostile));
					assert.equal(lines.length, 0);
				}

				console.log = () => {
					throw new Error("logger failed");
				};
				assert.doesNotThrow(() => marker(input));
			} finally {
				console.log = originalLog;
			}
		},
	};
}

const cases = [
	markerCase(
		"markFacetToolDispatch",
		markers.markFacetToolDispatch,
		{
			tediId: "tedi-example",
			runId: "run-example",
			toolCallId: "call-example",
			tool: "read",
			calleeMs: 12.5,
			authorityMs: 0,
			executeMs: 9,
			finishReason: "complete",
		},
		"facet_tool_dispatch",
	),
	markerCase(
		"markStepCompleted",
		markers.markStepCompleted,
		{
			tediId: "tedi-example",
			runId: "run-example",
			stepNumber: 0,
			finishReason: "stop",
			durationMs: 12.5,
			inputTokens: 123,
			outputTokens: 0,
		},
		"step",
	),
	markerCase(
		"markInferenceAuthorize",
		markers.markInferenceAuthorize,
		{
			runId: "run-example",
			provider: "example-provider",
			model: "example-model",
			source: "system",
			parseMs: 0,
			rpcMs: 2.5,
			totalMs: 3,
			estimatedInputTokens: 123,
			outcome: "authorized",
		},
		"inference_authorize",
	),
];

assert.deepEqual(
	cases.map(({ name }) => name).sort(),
	Object.keys(markers).sort(),
);
for (const testCase of cases) testCase.check();
