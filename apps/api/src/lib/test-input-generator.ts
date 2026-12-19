import {
	fitsSchema,
	generateValue,
	getDefaultByName,
	type JSONSchema,
} from "./json-schema-sampler";
import {
	extractValuesFromPrompts,
	findRelevantPrompt,
	type ExamplePrompt,
} from "./test-input-prompts";

/**
 * Options for generating test inputs
 */
export interface GenerateTestInputOptions {
	/** Example prompts from the app page - used to extract realistic values */
	examplePrompts?: ExamplePrompt[];
	/** Tool name to help match relevant prompts */
	toolName?: string;
	/** Tool description to help match relevant prompts */
	toolDescription?: string;
}

/**
 * Generate test input from a JSON Schema definition
 *
 * @param schema - JSON Schema for the tool's input
 * @param options - Optional configuration including example prompts
 * @returns Generated test input object
 */
export function generateTestInput(
	schema: JSONSchema | null | undefined,
	options?: GenerateTestInputOptions,
): Record<string, unknown> {
	if (!schema || !schema.properties) {
		return {};
	}

	const result: Record<string, unknown> = {};
	const required = new Set(schema.required || []);
	const { examplePrompts, toolName, toolDescription } = options || {};

	// Find the most relevant prompt for this tool
	const relevantPrompt = examplePrompts
		? findRelevantPrompt(examplePrompts, toolName, toolDescription)
		: null;

	// Generate values for all properties, prioritizing required ones
	for (const [key, propSchema] of Object.entries(schema.properties)) {
		// Always include required properties
		// Include optional properties if we can generate sensible defaults
		if (required.has(key) || getDefaultByName(key) !== undefined) {
			// First try to extract value from example prompts
			let value: unknown = null;

			if (examplePrompts && examplePrompts.length > 0) {
				value = extractValuesFromPrompts(examplePrompts, key, toolName);
			}

			// Fall back to schema-based generation when the prompt has no
			// value, or only one the schema would reject.
			if (
				value === null ||
				value === undefined ||
				!fitsSchema(value, propSchema)
			) {
				value = generateValue(key, propSchema);
			}

			result[key] = value;
		}
	}

	// If we have a relevant prompt and a "query" type field, use the prompt text
	if (relevantPrompt && Object.keys(result).length > 0) {
		const queryFields = [
			"query",
			"q",
			"search",
			"text",
			"prompt",
			"message",
			"input",
		];
		for (const field of queryFields) {
			const prompt = relevantPrompt.cleanPrompt || relevantPrompt.raw;
			const fieldSchema = schema.properties[field];
			if (
				field in result &&
				typeof result[field] === "string" &&
				fieldSchema &&
				fitsSchema(prompt, fieldSchema)
			) {
				// Use the clean prompt as the query value
				result[field] = prompt;
				break;
			}
		}
	}

	// If no properties were generated, try to generate at least the first required one
	if (
		Object.keys(result).length === 0 &&
		schema.required &&
		schema.required.length > 0
	) {
		const firstRequired = schema.required[0];
		if (firstRequired) {
			const propSchema = schema.properties[firstRequired];
			if (propSchema) {
				result[firstRequired] = generateValue(firstRequired, propSchema);
			}
		}
	}

	return result;
}
