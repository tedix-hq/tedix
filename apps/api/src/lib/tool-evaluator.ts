/**
 * AI-Powered Tool Evaluator
 *
 * Generates realistic test inputs for MCP tools on a model the caller already
 * admitted from an organization's Providers (`admitEvaluationModel`); this
 * module never picks a model, route or payer itself.
 */

import { generateText, type LanguageModel } from "ai";
import type { KernelExecutionAttempt } from "../rpc/routers/kernel/gateway-attribution";
import { safeErrorMetadata, safeTextMetadata } from "./safe-log-metadata";

// JSON Schema type (simplified for MCP tools)
export interface JSONSchema {
	type?: string;
	properties?: Record<string, JSONSchema>;
	required?: string[];
	items?: JSONSchema;
	description?: string;
	enum?: unknown[];
	default?: unknown;
	[key: string]: unknown;
}

export interface ToolEvaluatorModel {
	model: LanguageModel;
	/** Execution attempts the admitted model transport records, with reported usage. */
	attempts: readonly KernelExecutionAttempt[];
}

// Default timeout for the model call (30 seconds)
const AI_TIMEOUT_MS = 30_000;

function reportedTokens(attempts: readonly KernelExecutionAttempt[]): number {
	return attempts.reduce(
		(sum, attempt) =>
			sum +
			(attempt.usage?.inputTokens ?? 0) +
			(attempt.usage?.outputTokens ?? 0),
		0,
	);
}

/**
 * Parse JSON from AI response, handling markdown code blocks
 */
function parseJsonResponse<T>(response: string | null): T | null {
	if (!response) return null;

	try {
		// Try direct parse first
		return JSON.parse(response) as T;
	} catch {
		// Try extracting from markdown code block
		const codeBlockMatch = response.match(/```(?:json)?\s*([\s\S]*?)```/);
		if (codeBlockMatch?.[1]) {
			try {
				return JSON.parse(codeBlockMatch[1].trim()) as T;
			} catch {
				// Fall through
			}
		}

		// Try finding JSON object/array in the response
		const jsonMatch = response.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
		if (jsonMatch?.[1]) {
			try {
				return JSON.parse(jsonMatch[1]) as T;
			} catch {
				// Fall through
			}
		}
	}

	return null;
}

// =============================================================================
// 1. SMART TEST INPUT GENERATOR
// =============================================================================

export interface GenerateSmartTestInputResult {
	input: Record<string, unknown>;
	prompt: string;
	/** Usage the provider reported for the attempts that were sent. */
	tokensUsed: number;
	/** True when the admitted model produced the input, false for the deterministic fallback. */
	modelGenerated: boolean;
}

/**
 * Generate realistic test inputs for an MCP tool with an admitted model. A
 * failed or unparsable call returns the deterministic schema-based input.
 */
export async function generateSmartTestInput(
	selected: ToolEvaluatorModel,
	tool: {
		name: string;
		description?: string;
		inputSchema?: JSONSchema;
	},
): Promise<GenerateSmartTestInputResult> {
	const systemPrompt =
		"Generate a realistic test input for an MCP tool. Return ONLY valid JSON that matches the schema. Use realistic values that a real user might provide. Do not include any explanation or markdown - just the JSON object.";

	const userPrompt = `Tool: ${tool.name}
Description: ${tool.description || "No description provided"}
Schema: ${JSON.stringify(tool.inputSchema || { type: "object", properties: {} }, null, 2)}

Generate a realistic test input:`;

	let response: string | null = null;
	try {
		const result = await generateText({
			model: selected.model,
			instructions: systemPrompt,
			prompt: userPrompt,
			maxOutputTokens: 500,
			maxRetries: 0,
			abortSignal: AbortSignal.timeout(AI_TIMEOUT_MS),
		});
		response = result.text || null;
	} catch (error) {
		console.error("[ToolEvaluator] Model call failed", {
			messageCount: 2,
			prompt: await safeTextMetadata(`${systemPrompt}\n${userPrompt}`),
			maxTokens: 500,
			error: await safeErrorMetadata(error),
		});
	}

	const parsed = parseJsonResponse<Record<string, unknown>>(response);
	const modelGenerated =
		typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);

	return {
		input: modelGenerated
			? (parsed as Record<string, unknown>)
			: generateFallbackInput(tool.inputSchema),
		prompt: userPrompt,
		tokensUsed: reportedTokens(selected.attempts),
		modelGenerated,
	};
}

/**
 * Generate fallback input based on schema when AI fails
 */
function generateFallbackInput(schema?: JSONSchema): Record<string, unknown> {
	if (!schema?.properties) return {};

	const result: Record<string, unknown> = {};

	for (const [key, propSchema] of Object.entries(schema.properties)) {
		if (propSchema.default !== undefined) {
			result[key] = propSchema.default;
		} else if (propSchema.enum && propSchema.enum.length > 0) {
			result[key] = propSchema.enum[0];
		} else {
			switch (propSchema.type) {
				case "string":
					result[key] = `test_${key}`;
					break;
				case "number":
				case "integer":
					result[key] = 1;
					break;
				case "boolean":
					result[key] = true;
					break;
				case "array":
					result[key] = [];
					break;
				case "object":
					result[key] = {};
					break;
				default:
					result[key] = null;
			}
		}
	}

	return result;
}
