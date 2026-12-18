import { isRecord } from "@tedix/api-contract/utils/is-record";
import { parseDocument } from "yaml";

/** Coerce comma-separated strings to arrays (MCP tools may send strings). Returns null for falsy values. */
export function coerceArray(val: unknown): string[] | null {
	if (!val) return null;
	if (Array.isArray(val)) return val as string[];
	if (typeof val === "string")
		return val
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
	return null;
}

/** Like coerceArray but returns undefined instead of null — for partial update objects where undefined means "omit field". */
export function coerceArrayOptional(val: unknown): string[] | undefined {
	if (val === undefined) return undefined;
	if (!val) return undefined;
	if (Array.isArray(val)) return val as string[];
	if (typeof val === "string")
		return val
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
	return undefined;
}

export const MCP_TOOLS_METADATA_KEY = "io.modelcontextprotocol/tools";

function uniqueStrings(values: Iterable<string | null | undefined>): string[] {
	return [
		...new Set(
			[...values].map((value) => value?.trim()).filter(Boolean) as string[],
		),
	];
}

function coerceToolNames(value: unknown): string[] {
	if (Array.isArray(value)) {
		return uniqueStrings(value.flatMap((item) => coerceToolNames(item)));
	}
	if (typeof value !== "string") return [];
	return uniqueStrings(
		value
			.split(/[\s,]+/)
			.map((item) => item.trim())
			.filter(Boolean),
	);
}

function parseSkillFrontmatter(content?: string): Record<string, unknown> {
	if (!content?.startsWith("---")) return {};
	const end = content.indexOf("\n---", 3);
	if (end === -1) return {};
	const raw = content.slice(3, end);
	try {
		const parsed = parseDocument(raw, { prettyErrors: false }).toJSON();
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

export function stripSkillFrontmatter(content: string): string {
	if (!content.startsWith("---")) return content;
	const end = content.indexOf("\n---", 3);
	if (end === -1) return content;
	let body = content.slice(end + "\n---".length);
	if (body.startsWith("\r\n")) body = body.slice(2);
	else if (body.startsWith("\n")) body = body.slice(1);
	return body.trimStart();
}

export function extractMcpToolMetadata(content?: string): string[] {
	const frontmatter = parseSkillFrontmatter(content);
	const metadata = isRecord(frontmatter.metadata)
		? frontmatter.metadata
		: undefined;
	return uniqueStrings([
		...coerceToolNames(metadata?.[MCP_TOOLS_METADATA_KEY]),
		...coerceToolNames(frontmatter[MCP_TOOLS_METADATA_KEY]),
	]);
}

export function mergeToolSlugsFromInputAndMetadata(input: {
	toolSlugs?: string[];
	content?: string;
}): { allToolSlugs: string[]; metadataToolSlugs: string[] } {
	const metadataToolSlugs = extractMcpToolMetadata(input.content);
	return {
		metadataToolSlugs,
		allToolSlugs: uniqueStrings([
			...(input.toolSlugs ?? []),
			...metadataToolSlugs,
		]),
	};
}
