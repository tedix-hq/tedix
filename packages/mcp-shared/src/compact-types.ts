/**
 * @tedix/mcp — Compact Type Generation
 *
 * Generates TypeScript-like type declarations from JSON Schema tool
 * descriptors for Code Mode. Shared by apps/mcp (customer-facing MCP) and
 * apps/tedi (tedi runtime MCP).
 *
 * - buildCompactTypes: shallow method signatures for the `code` tool
 *   description. No JSDoc or field descriptions.
 * - renderSchemaType / resultTypeFromSchema: one bounded schema walker.
 * - buildToolDeclaration: one tool as a .d.ts-style declaration for
 *   discover.describe({ callable, format: "ts" }).
 *
 * @see docs/engineering/mcp/codemode.md
 */

import type { JsonSchemaToolDescriptors } from "@cloudflare/codemode";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	fittedSchemaType,
	IDENTIFIER,
	propertyKey,
	resultTypeFromSchema,
	schemaPropertyToTs,
} from "./schema-type-rendering";

export {
	type RenderSchemaTypeOptions,
	renderSchemaType,
	resultTypeFromSchema,
	schemaPrimitiveToTs,
	schemaPropertyToTs,
} from "./schema-type-rendering";

// =============================================================================
// TYPES
// =============================================================================

export interface NamespaceGroup {
	fns: Record<string, (args: Record<string, unknown>) => Promise<unknown>>;
	schemas: JsonSchemaToolDescriptors;
}

// =============================================================================
// COMPACT TYPE GENERATION — minimal signatures, no JSDoc/descriptions
// =============================================================================

/**
 * Build compact type declarations for the code tool description.
 *
 * Emits typed method signatures with shallow parameter types — enough for
 * the LLM to call tools correctly. No JSDoc, no separate type declarations,
 * no field descriptions. Use discover.search() for full detail.
 */
export function buildCompactTypes(
	namespaceGroups: Map<string, NamespaceGroup>,
): string {
	const blocks: string[] = [];

	for (const [ns, group] of namespaceGroups) {
		const methods: string[] = [];
		for (const [toolName, schema] of Object.entries(group.schemas)) {
			const props = schema.inputSchema?.properties as
				| Record<string, Record<string, unknown>>
				| undefined;
			const required = new Set(
				(schema.inputSchema?.required as string[] | undefined) ?? [],
			);

			let paramType: string;
			if (!props || Object.keys(props).length === 0) {
				paramType = "Record<string, unknown>";
			} else {
				const fields = Object.entries(props).map(([name, prop]) => {
					const opt = required.has(name) ? "" : "?";
					return `${propertyKey(name)}${opt}: ${schemaPropertyToTs(prop)}`;
				});
				paramType = `{ ${fields.join("; ")} }`;
			}

			methods.push(
				`  function ${toolName}(input: ${paramType}): Promise<unknown>;`,
			);
		}
		blocks.push(`declare namespace ${ns} {\n${methods.join("\n")}\n}`);
	}

	return blocks.join("\n\n");
}

// =============================================================================
// TOOL DECLARATION — discover.describe({ callable, format: "ts" })
// =============================================================================

const MAX_FIELD_TYPE_CHARS = 600;
const MAX_FIELD_DOC_CHARS = 400;
const MAX_INPUT_CHARS = 8_000;
const MAX_OUTPUT_CHARS = 2_000;

/** Make text safe inside a JSDoc block: no comment breakout, one line per row. */
export function escapeJsDoc(text: string): string {
	return text.replace(/\*\//g, "*\\/").replace(/\r\n?/g, "\n").trim();
}

function jsDoc(text: string, indent: string): string[] {
	const lines = escapeJsDoc(text).split("\n");
	if (lines.length === 1) return [`${indent}/** ${lines[0]} */`];
	return [
		`${indent}/**`,
		...lines.map((line) => `${indent} *${line ? ` ${line}` : ""}`),
		`${indent} */`,
	];
}

function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function inputFieldNotes(property: unknown): string {
	if (!isRecord(property)) return "";
	const { minimum, maximum, maxItems, format, description } = property;
	const notes: string[] = [];
	if (typeof minimum === "number" && typeof maximum === "number") {
		notes.push(`${minimum}-${maximum}.`);
	} else if (typeof minimum === "number") {
		notes.push(`Min: ${minimum}.`);
	} else if (typeof maximum === "number") {
		notes.push(`Max: ${maximum}.`);
	}
	if (typeof maxItems === "number") notes.push(`Max items: ${maxItems}.`);
	if (typeof format === "string" && format) notes.push(`Format: ${format}.`);
	if (typeof description === "string" && description) notes.push(description);
	if (property.default !== undefined) {
		notes.push(`Default: ${clip(JSON.stringify(property.default) ?? "", 80)}`);
	}
	return clip(notes.join(" "), MAX_FIELD_DOC_CHARS);
}

function inputDeclaration(inputSchema: unknown): string[] {
	const schema = isRecord(inputSchema) ? inputSchema : {};
	const properties = isRecord(schema.properties) ? schema.properties : {};
	const required = new Set(
		Array.isArray(schema.required) ? schema.required : [],
	);
	const names = Object.keys(properties);
	if (names.length === 0) return ["type Input = Record<string, unknown>;"];
	// Required fields first, so a size cut never drops one before an optional.
	const ordered = [
		...names.filter((name) => required.has(name)),
		...names.filter((name) => !required.has(name)),
	];
	const lines = ["interface Input {"];
	let length = 0;
	let omitted = 0;
	for (const name of ordered) {
		const property = properties[name];
		const field: string[] = [];
		const notes = inputFieldNotes(property);
		if (notes) field.push(...jsDoc(notes, "  "));
		const type = fittedSchemaType(property, MAX_FIELD_TYPE_CHARS, schema);
		field.push(
			`  ${propertyKey(name)}${required.has(name) ? "" : "?"}: ${type};`,
		);
		const size = field.reduce((sum, line) => sum + line.length + 1, 0);
		if (length + size > MAX_INPUT_CHARS) {
			omitted = ordered.length - ordered.indexOf(name);
			break;
		}
		length += size;
		lines.push(...field);
	}
	if (omitted > 0) {
		lines.push(
			`  // ${omitted} more fields omitted; describe with format "json" for the full schema.`,
			"  [key: string]: unknown;",
		);
	}
	lines.push("}");
	return lines;
}

export interface ToolDeclarationInput {
	namespace: string;
	tool: string;
	description?: string;
	inputSchema?: unknown;
	outputSchema?: unknown;
	/** Output schema was sampled from results rather than declared. */
	outputInferred?: boolean;
	/** Set when the caller lacks scopes; the declaration then leads with them. */
	missingScopes?: readonly string[];
}

/** One tool as a .d.ts-style declaration: Input, Output and the function. */
export function buildToolDeclaration(input: ToolDeclarationInput): string {
	const lines: string[] = [];
	if (input.missingScopes) {
		lines.push(
			`// not callable by you: missing scopes ${
				input.missingScopes
					.map((scope) => scope.replace(/\s+/g, " "))
					.join(", ") || "(none listed)"
			}`,
		);
	}
	lines.push(...inputDeclaration(input.inputSchema));
	if (input.outputSchema === undefined) {
		lines.push("type Output = unknown;");
	} else {
		if (input.outputInferred) {
			lines.push(
				"/** Advisory: inferred from sampled results, not a declared contract. */",
			);
		}
		lines.push(
			`type Output = ${resultTypeFromSchema(input.outputSchema, MAX_OUTPUT_CHARS)};`,
		);
	}
	const doc = input.description?.trim() ? jsDoc(input.description, "  ") : [];
	if (IDENTIFIER.test(input.namespace) && IDENTIFIER.test(input.tool)) {
		lines.push(
			`declare namespace ${input.namespace} {`,
			...doc,
			`  function ${input.tool}(input: Input): Promise<Output>;`,
			"}",
		);
	} else {
		// Not expressible as a namespace member; the callable is a string key.
		const callable = JSON.stringify(`${input.namespace}.${input.tool}`);
		lines.push(
			...doc.map((line) => line.slice(2)),
			`declare function call(input: Input): Promise<Output>; // ${callable}`,
		);
	}
	return lines.join("\n");
}
