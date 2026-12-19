interface ValidationResult {
	valid: boolean;
	issues: string[];
}

/**
 * Validate tool output for basic sanity checks
 *
 * @param output - The tool output to validate
 * @returns Validation result with any issues found
 */
export function validateToolOutput(output: unknown): ValidationResult {
	const issues: string[] = [];

	// Check for null/undefined
	if (output === null || output === undefined) {
		issues.push("Output is null or undefined");
		return { valid: false, issues };
	}

	// Check for error responses
	if (typeof output === "object" && output !== null) {
		const obj = output as Record<string, unknown>;

		// Check for error indicators
		if (obj.error || obj.Error || obj.ERROR) {
			issues.push("Output contains error field");
		}
		if (obj.isError === true) {
			issues.push("Output is an MCP tool error");
		}

		// Check for empty content in MCP response format
		if (Array.isArray(obj.content) && obj.content.length === 0) {
			issues.push("Output content array is empty");
		}
	}

	// Check for empty arrays
	if (Array.isArray(output) && output.length === 0) {
		issues.push("Output is an empty array");
	}

	// Check for empty strings
	if (typeof output === "string" && output.trim() === "") {
		issues.push("Output is an empty string");
	}

	return {
		valid: issues.length === 0,
		issues,
	};
}

/**
 * Truncate output to a maximum size (for storage)
 *
 * @param output - Output to truncate
 * @param maxBytes - Maximum size in bytes
 * @returns Truncated output (as string if truncated)
 */
export function truncateOutput(
	output: unknown,
	maxBytes: number = 10000,
): unknown {
	// Handle null/undefined
	if (output === null || output === undefined) {
		return output;
	}

	const str = JSON.stringify(output);

	// JSON.stringify can return undefined for certain inputs
	if (!str) {
		return output;
	}

	const encoder = new TextEncoder();
	// The workflow wraps primitives, arrays and truncated strings in { value }.
	const persisted =
		typeof output === "object" && !Array.isArray(output)
			? str
			: `{"value":${str}}`;
	const originalBytes = encoder.encode(persisted).byteLength;
	if (originalBytes <= maxBytes) return output;

	const stringBytes = (value: string): number =>
		encoder.encode(JSON.stringify({ value })).byteLength;
	// Even the empty wrapped string needs 12 bytes; smaller budgets use it
	// deterministically as the smallest representation supported by the caller.
	if (maxBytes < stringBytes("")) return "";

	const marker = `...[TRUNCATED, original size: ${originalBytes} bytes]`;
	const suffix = stringBytes(marker) <= maxBytes ? marker : "";
	const characters = [...(suffix ? str : marker)];
	let start = 0;
	let end = characters.length;
	while (start < end) {
		const middle = Math.ceil((start + end) / 2);
		const candidate = `${characters.slice(0, middle).join("")}${suffix}`;
		if (stringBytes(candidate) <= maxBytes) start = middle;
		else end = middle - 1;
	}
	return `${characters.slice(0, start).join("")}${suffix}`;
}
