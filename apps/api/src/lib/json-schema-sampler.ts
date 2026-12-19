interface JSONSchemaProperty {
	type?: string;
	enum?: unknown[];
	default?: unknown;
	minimum?: number;
	maximum?: number;
	exclusiveMinimum?: number;
	exclusiveMaximum?: number;
	minLength?: number;
	maxLength?: number;
	minItems?: number;
	maxItems?: number;
	pattern?: string;
	format?: string;
	items?: JSONSchemaProperty;
	properties?: Record<string, JSONSchemaProperty>;
	required?: string[];
	description?: string;
}

export interface JSONSchema {
	type?: string;
	properties?: Record<string, JSONSchemaProperty>;
	required?: string[];
}

/**
 * Map of property name patterns to sensible default values
 */
const NAME_DEFAULTS: Array<{
	patterns: RegExp[];
	generator: () => unknown;
}> = [
	// IDs and identifiers
	{
		patterns: [/^id$/i, /Id$/i, /_id$/i, /uuid$/i],
		generator: () => "test-id-123",
	},
	// Queries and searches
	{
		patterns: [/^query$/i, /^search$/i, /^q$/i, /^term$/i, /^keyword/i],
		generator: () => "test search query",
	},
	// Names
	{
		patterns: [/^name$/i, /Name$/i, /^title$/i],
		generator: () => "Test Name",
	},
	// Emails
	{
		patterns: [/email/i, /^e-?mail$/i],
		generator: () => "test@example.com",
	},
	// URLs
	{
		patterns: [/^url$/i, /Url$/i, /^link$/i, /^href$/i, /^uri$/i],
		generator: () => "https://example.com",
	},
	// Descriptions and text
	{
		patterns: [/^description$/i, /^desc$/i, /^content$/i, /^body$/i, /^text$/i],
		generator: () => "This is a test description.",
	},
	// Limits and pagination
	{
		patterns: [/^limit$/i, /^count$/i, /^size$/i, /^pageSize$/i],
		generator: () => 10,
	},
	{
		patterns: [/^offset$/i, /^skip$/i, /^page$/i],
		generator: () => 0,
	},
	// Dates
	{
		patterns: [
			/date/i,
			/time/i,
			/^at$/i,
			/^from$/i,
			/^to$/i,
			/^start$/i,
			/^end$/i,
		],
		generator: () => new Date().toISOString(),
	},
	// Locations
	{
		patterns: [/^location$/i, /^city$/i, /^address$/i, /^place$/i],
		generator: () => "Berlin, Germany",
	},
	{
		patterns: [/^lat$/i, /^latitude$/i],
		generator: () => 52.52,
	},
	{
		patterns: [/^lon$/i, /^lng$/i, /^longitude$/i],
		generator: () => 13.405,
	},
	// Prices and money
	{
		patterns: [/price/i, /cost/i, /amount/i, /^min$/i, /^max$/i],
		generator: () => 100,
	},
	{
		patterns: [/currency/i],
		generator: () => "USD",
	},
	// Categories and types
	{
		patterns: [/^type$/i, /^category$/i, /^kind$/i],
		generator: () => "default",
	},
	// Phone numbers
	{
		patterns: [/phone/i, /mobile/i, /tel/i],
		generator: () => "+1234567890",
	},
	// Countries and regions
	{
		patterns: [/^country$/i, /^countryCode$/i, /^region$/i],
		generator: () => "US",
	},
	// Language
	{
		patterns: [/^lang$/i, /^language$/i, /^locale$/i],
		generator: () => "en",
	},
	// Sort and order
	{
		patterns: [/^sort$/i, /^order$/i, /^sortBy$/i, /^orderBy$/i],
		generator: () => "relevance",
	},
	// Filters and flags
	{
		patterns: [/^filter$/i, /^enabled$/i, /^active$/i, /^visible$/i],
		generator: () => true,
	},
];

/**
 * Get a default value based on property name
 */
export function getDefaultByName(name: string): unknown | undefined {
	for (const { patterns, generator } of NAME_DEFAULTS) {
		if (patterns.some((p) => p.test(name))) {
			return generator();
		}
	}
	return undefined;
}

/** Whether a guessed value satisfies the schema's type, enum and bounds. */
export function fitsSchema(
	value: unknown,
	schema: JSONSchemaProperty,
): boolean {
	if (schema.enum && !schema.enum.includes(value)) return false;
	const type = schema.type ?? typeof value;
	if (typeof value === "string" && type === "string") {
		return (
			!schema.format &&
			!schema.pattern &&
			value.length >= (schema.minLength ?? 0) &&
			value.length <= (schema.maxLength ?? Number.POSITIVE_INFINITY)
		);
	}
	if (typeof value === "number" && (type === "number" || type === "integer")) {
		return (
			(type !== "integer" || Number.isInteger(value)) &&
			value >= (schema.minimum ?? Number.NEGATIVE_INFINITY) &&
			value <= (schema.maximum ?? Number.POSITIVE_INFINITY) &&
			(schema.exclusiveMinimum === undefined ||
				value > schema.exclusiveMinimum) &&
			(schema.exclusiveMaximum === undefined || value < schema.exclusiveMaximum)
		);
	}
	return typeof value === "boolean" && type === "boolean";
}

/**
 * Generate a value for a JSON Schema property
 */
export function generateValue(
	name: string,
	schema: JSONSchemaProperty,
): unknown {
	// Use explicit default if provided
	if (schema.default !== undefined) {
		return schema.default;
	}

	// Use enum value if available
	if (schema.enum && schema.enum.length > 0) {
		return schema.enum[0];
	}

	// Try to get smart default by name
	const nameDefault = getDefaultByName(name);
	if (nameDefault !== undefined && fitsSchema(nameDefault, schema)) {
		return nameDefault;
	}

	// Fall back to type-based defaults
	switch (schema.type) {
		case "string":
			return generateStringValue(schema);
		case "number":
		case "integer":
			return generateNumberValue(schema);
		case "boolean":
			return true;
		case "array":
			return generateArrayValue(schema);
		case "object":
			return generateObjectValue(schema);
		case "null":
			return null;
		default:
			// For unknown types, return a simple string
			return "test";
	}
}

/**
 * Generate a string value based on format or pattern
 */
function generateStringValue(schema: JSONSchemaProperty): string {
	// Handle known formats
	switch (schema.format) {
		case "email":
			return "test@example.com";
		case "uri":
		case "url":
			return "https://example.com";
		case "date":
			return new Date().toISOString().split("T")[0] ?? "2024-01-15";
		case "date-time":
			return new Date().toISOString();
		case "time":
			return "12:00:00";
		case "uuid":
			return "550e8400-e29b-41d4-a716-446655440000";
		case "hostname":
			return "example.com";
		case "ipv4":
			return "192.168.1.1";
		case "ipv6":
			return "::1";
	}

	// Use minLength/maxLength hints
	const minLen = schema.minLength || 1;
	const maxLen = schema.maxLength || 100;
	const targetLen = Math.min(minLen + 10, maxLen);

	// Generate string of appropriate length
	const base = "test_value";
	if (base.length >= targetLen) {
		return base.slice(0, targetLen);
	}
	return base.padEnd(targetLen, "_");
}

/** Return the adjacent IEEE-754 value so even narrow exclusive ranges work. */
function adjacentNumber(value: number, direction: 1 | -1): number {
	if (value === 0) return direction * Number.MIN_VALUE;
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, value);
	const bits = view.getBigUint64(0);
	const step = BigInt(direction) * (value > 0 ? 1n : -1n);
	view.setBigUint64(0, bits + step);
	return view.getFloat64(0);
}

/**
 * Generate a number value respecting inclusive and exclusive bounds
 */
function generateNumberValue(schema: JSONSchemaProperty): number {
	let minimum = schema.minimum;
	let maximum = schema.maximum;
	if (schema.exclusiveMinimum !== undefined) {
		minimum = Math.max(
			minimum ?? Number.NEGATIVE_INFINITY,
			adjacentNumber(schema.exclusiveMinimum, 1),
		);
	}
	if (schema.exclusiveMaximum !== undefined) {
		maximum = Math.min(
			maximum ?? Number.POSITIVE_INFINITY,
			adjacentNumber(schema.exclusiveMaximum, -1),
		);
	}
	if (schema.type === "integer") {
		if (minimum !== undefined) minimum = Math.ceil(minimum);
		if (maximum !== undefined) maximum = Math.floor(maximum);
	}
	if (minimum !== undefined && maximum !== undefined) {
		const range = maximum - minimum;
		const midpoint = Number.isFinite(range)
			? minimum + range / 2
			: minimum / 2 + maximum / 2;
		return Math.min(
			Math.max(
				schema.type === "integer" ? Math.floor(midpoint) : midpoint,
				minimum,
			),
			maximum,
		);
	}
	return minimum ?? maximum ?? 50;
}

/**
 * Generate an array value
 */
function generateArrayValue(schema: JSONSchemaProperty): unknown[] {
	const length = Math.min(
		Math.max(schema.minItems ?? 0, schema.items ? 1 : 0),
		schema.maxItems ?? Number.POSITIVE_INFINITY,
	);
	return Array.from({ length }, () =>
		generateValue("item", schema.items ?? {}),
	);
}

/**
 * Generate an object value
 */
function generateObjectValue(
	schema: JSONSchemaProperty,
): Record<string, unknown> {
	if (!schema.properties) {
		return {};
	}

	const result: Record<string, unknown> = {};
	const required = new Set(schema.required || []);

	// Generate values for required properties
	for (const [key, propSchema] of Object.entries(schema.properties)) {
		if (required.has(key)) {
			result[key] = generateValue(key, propSchema);
		}
	}

	return result;
}
