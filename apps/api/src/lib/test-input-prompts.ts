/**
 * Example prompt extracted from a ChatGPT app page
 */
export interface ExamplePrompt {
	raw: string;
	cleanPrompt: string;
	appMention: string;
}

/**
 * Common parameter patterns to extract from prompts
 */
const PROMPT_PARAMETER_PATTERNS: Array<{
	paramNames: string[];
	patterns: RegExp[];
}> = [
	// Query/search terms
	{
		paramNames: ["query", "search", "q", "term", "keyword", "text"],
		patterns: [
			/search\s+(?:for\s+)?["']?([^"'\n]+)["']?/i,
			/find\s+["']?([^"'\n]+)["']?/i,
			/look\s+(?:for|up)\s+["']?([^"'\n]+)["']?/i,
			/["']([^"']{5,50})["']/i, // Quoted text
		],
	},
	// URLs
	{
		paramNames: ["url", "link", "website", "uri", "href"],
		patterns: [/(https?:\/\/[^\s]+)/i],
	},
	// Locations
	{
		paramNames: ["location", "city", "place", "address", "destination"],
		patterns: [
			/(?:in|to|from|at|near)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/,
			/([A-Z][a-z]+(?:,\s*[A-Z]{2})?)\s+weather/i,
		],
	},
	// Numbers/quantities
	{
		paramNames: ["limit", "count", "number", "amount", "max", "top"],
		patterns: [
			/(?:top|first|last)\s+(\d+)/i,
			/(\d+)\s+(?:items|results|entries)/i,
		],
	},
	// Dates
	{
		paramNames: ["date", "when", "time", "day"],
		patterns: [
			/(today|tomorrow|yesterday)/i,
			/(next\s+(?:week|month|year))/i,
			/(\d{4}-\d{2}-\d{2})/,
		],
	},
];

/**
 * Extract parameter values from example prompts
 */
export function extractValuesFromPrompts(
	prompts: ExamplePrompt[],
	paramName: string,
	_toolName?: string,
): string | number | null {
	// Find matching parameter pattern
	const patternConfig = PROMPT_PARAMETER_PATTERNS.find((p) =>
		p.paramNames.some(
			(name) =>
				name.toLowerCase() === paramName.toLowerCase() ||
				paramName.toLowerCase().includes(name.toLowerCase()),
		),
	);

	if (!patternConfig) return null;

	// Try each prompt
	for (const prompt of prompts) {
		const text = prompt.cleanPrompt || prompt.raw;

		// Try each pattern
		for (const pattern of patternConfig.patterns) {
			const match = pattern.exec(text);
			if (match?.[1]) {
				const value = match[1].trim();

				// Convert to number if the param expects a number
				if (
					["limit", "count", "number", "amount", "max", "top"].some((n) =>
						paramName.toLowerCase().includes(n),
					)
				) {
					const num = Number.parseInt(value, 10);
					if (!Number.isNaN(num)) return num;
				}

				return value;
			}
		}
	}

	return null;
}

/**
 * Find the most relevant prompt for a tool based on tool name/description
 */
export function findRelevantPrompt(
	prompts: ExamplePrompt[],
	toolName?: string,
	toolDescription?: string,
): ExamplePrompt | null {
	if (!prompts || prompts.length === 0) return null;

	// Build keywords from tool name and description
	const keywords: string[] = [];
	if (toolName) {
		// Split camelCase and snake_case
		keywords.push(
			...toolName
				.split(/(?=[A-Z])|_|-/)
				.map((s) => s.toLowerCase())
				.filter((s) => s.length > 2),
		);
	}
	if (toolDescription) {
		// Extract key verbs and nouns
		const descWords = toolDescription
			.toLowerCase()
			.split(/\s+/)
			.filter((w) => w.length > 3);
		keywords.push(...descWords.slice(0, 5));
	}

	if (keywords.length === 0) {
		return prompts[0] ?? null;
	}

	// Score each prompt by keyword matches
	let bestPrompt: ExamplePrompt | null = null;
	let bestScore = 0;

	for (const prompt of prompts) {
		const text = (prompt.cleanPrompt || prompt.raw).toLowerCase();
		let score = 0;

		for (const keyword of keywords) {
			if (text.includes(keyword)) {
				score++;
			}
		}

		if (score > bestScore) {
			bestScore = score;
			bestPrompt = prompt;
		}
	}

	return bestPrompt || prompts[0] || null;
}
