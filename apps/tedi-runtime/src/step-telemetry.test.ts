import assert from "node:assert/strict";
import {
	bodyExecutionUsageFromSteps,
	facetToolCallOutcomes,
	shapeStepTelemetry,
	summarizeToolSteps,
} from "./step-telemetry";

// Terminal telemetry distinguishes completed, failed, and unfinished tools.
{
	const outcomes = facetToolCallOutcomes([
		{
			finishReason: "facet-tool-proxy",
			toolNames: ["tedix_mcp_code"],
			toolResultCount: 1,
		},
		{
			finishReason: "facet-tool-error",
			toolNames: ["browser_execute"],
			toolResultCount: 1,
		},
		{
			finishReason: "facet-tool-proxy",
			toolNames: ["incomplete_call"],
			toolResultCount: 0,
		},
	]);
	assert.deepEqual(outcomes, [
		{ name: "tedix_mcp_code", ok: true },
		{ name: "browser_execute", ok: false },
		{ name: "incomplete_call", ok: false },
	]);
}

// Ledger metadata retains measurements and tool names without raw content.
{
	const routingReason = "r".repeat(500);
	const payload = shapeStepTelemetry(
		{
			stepNumber: 2,
			model: { provider: "workers-ai", modelId: "@cf/openai/gpt-oss-120b" },
			finishReason: "tool-calls",
			text: "partial answer",
			toolCalls: [
				{ toolName: "search", input: { query: "private query" } },
				{ toolName: "fetch" },
			],
			toolResults: [{ output: "private result" }],
			usage: {
				inputTokens: 1200,
				outputTokens: 80,
				totalTokens: 1280,
				inputTokenDetails: { cacheReadTokens: 1000, cacheWriteTokens: 64 },
				outputTokenDetails: { reasoningTokens: 10 },
			},
			providerMetadata: {
				cloudflareAutoRouter: {
					routedModel: " openai/gpt-5.6-luna ",
					routingReason: `${routingReason}overflow`,
					routingDecisionId: "decision-1",
					requestId: "request-1",
					ignored: "private metadata",
				},
			},
		},
		12.6,
	);

	assert.deepEqual(JSON.parse(JSON.stringify(payload)), {
		source: "pi-provider-receipt",
		stepNumber: 2,
		provider: "workers-ai",
		model: "@cf/openai/gpt-oss-120b",
		finishReason: "tool-calls",
		toolCallCount: 2,
		toolResultCount: 1,
		toolNames: ["search", "fetch"],
		textLength: 14,
		durationMs: 13,
		usage: {
			inputTokens: 1200,
			outputTokens: 80,
			totalTokens: 1280,
			reasoningTokens: 10,
			cacheReadTokens: 1000,
			cacheWriteTokens: 64,
		},
		autoRouter: {
			routedModel: "openai/gpt-5.6-luna",
			routingReason,
			routingDecisionId: "decision-1",
			requestId: "request-1",
		},
	});
}

// Extra provider fields cannot fill unavailable receipt measurements.
{
	const reported = { inputTokens: 500, outputTokens: 40, totalTokens: 540 };
	const legacyUsage = {
		...reported,
		cachedInputTokens: 480,
		reasoningTokens: 5,
	};
	assert.deepEqual(shapeStepTelemetry({ usage: legacyUsage }).usage, {
		...reported,
		cacheReadTokens: null,
		reasoningTokens: null,
		cacheWriteTokens: null,
	});
	const detailedZero = shapeStepTelemetry({
		usage: {
			...legacyUsage,
			inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 0 },
			outputTokenDetails: { reasoningTokens: 0 },
		},
	});
	assert.deepEqual(detailedZero.usage, {
		...reported,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		reasoningTokens: 0,
	});
}

// An incomplete receipt stays readable without fabricating measurements.
{
	const payload = shapeStepTelemetry(
		{ providerMetadata: { cloudflareAutoRouter: { ignored: "private" } } },
		Number.NaN,
	);
	assert.equal(payload.finishReason, "unknown");
	assert.deepEqual(payload.toolNames, []);
	assert.equal(payload.durationMs, null);
	assert.equal(payload.autoRouter, undefined);
	assert.deepEqual(payload.usage, {
		inputTokens: null,
		outputTokens: null,
		totalTokens: null,
		reasoningTokens: null,
		cacheReadTokens: null,
		cacheWriteTokens: null,
	});
}

assert.equal(shapeStepTelemetry({}, -5).durationMs, 0);

// Usage totals keep the observed model when only that model reported tokens.
{
	const identity = { provider: "workers-ai", model: "@cf/openai/gpt-oss-120b" };
	const usage = bodyExecutionUsageFromSteps([
		{
			...identity,
			usage: {
				inputTokens: 100,
				outputTokens: 10,
				reasoningTokens: 3,
				cacheReadTokens: 5,
			},
		},
		{
			...identity,
			usage: {
				inputTokens: 200,
				outputTokens: 20,
				reasoningTokens: 4,
				cacheWriteTokens: 4,
			},
		},
		{},
		shapeStepTelemetry({ model: { provider: "azure.chat", modelId: "other" } }),
	]);
	assert.deepEqual(usage, {
		...identity,
		inputTokens: 300,
		outputTokens: 30,
		reasoningTokens: 7,
		cacheReadTokens: 5,
		cacheWriteTokens: 4,
	});

	// A zero-only report still identifies the provider and model.
	assert.deepEqual(
		bodyExecutionUsageFromSteps([{ ...identity, usage: { outputTokens: 0 } }]),
		{
			...identity,
			inputTokens: null,
			outputTokens: 0,
			reasoningTokens: null,
			cacheReadTokens: null,
			cacheWriteTokens: null,
		},
	);
}

// Mixed or incomplete identities must not attribute usage to a single model.
{
	const known = {
		provider: "azure.chat",
		model: "gpt-5.6-terra",
		usage: { inputTokens: 10 },
	};
	const otherSteps: Parameters<typeof bodyExecutionUsageFromSteps>[0] = [
		{ ...known, provider: "another-provider" },
		{ ...known, model: "another-deployment" },
		{ provider: known.provider, usage: { totalTokens: 5 } },
		{ model: known.model, usage: { inputTokens: 0 } },
	];
	for (const other of otherSteps) {
		const usage = bodyExecutionUsageFromSteps([other, known]);
		assert.equal(usage.provider, null);
		assert.equal(usage.model, null);
	}
}

// A turn with tools but no token reports must not look like a reported zero.
{
	const toolStep = { toolCallCount: 1 };
	assert.equal(summarizeToolSteps([toolStep]).totalTokens, null);
	assert.equal(
		summarizeToolSteps([{ ...toolStep, usage: { totalTokens: 0 } }])
			.totalTokens,
		0,
	);
}
