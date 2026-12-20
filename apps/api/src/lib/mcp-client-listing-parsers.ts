import { isRecord } from "@tedix/api-contract/utils/is-record";

/** SEP-2640 skills/list entry. Resource bytes are intentionally not fetched during scans. */
export interface McpSkillManifest {
	uri: string;
	frontmatter: Record<string, unknown>;
	resources: Array<{ uri: string; digest: string; size: number }> | "dynamic";
}

export function parseMcpSkillManifest(value: unknown): McpSkillManifest {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("Invalid skills/list entry: expected an object");
	}
	const entry = value as Record<string, unknown>;
	if (typeof entry.uri !== "string" || entry.uri.length === 0) {
		throw new Error("Invalid skills/list entry: uri is required");
	}
	if (
		!entry.frontmatter ||
		typeof entry.frontmatter !== "object" ||
		Array.isArray(entry.frontmatter)
	) {
		throw new Error("Invalid skills/list entry: frontmatter must be an object");
	}
	const frontmatter = entry.frontmatter as Record<string, unknown>;
	if (
		typeof frontmatter.name !== "string" ||
		typeof frontmatter.description !== "string"
	) {
		throw new Error(
			"Invalid skills/list entry: frontmatter name and description are required",
		);
	}
	if (entry.resources === "dynamic")
		return { uri: entry.uri, frontmatter, resources: "dynamic" };
	if (!Array.isArray(entry.resources)) {
		throw new Error(
			'Invalid skills/list entry: resources must be an array or "dynamic"',
		);
	}
	const resources = entry.resources.map((resource) => {
		if (!resource || typeof resource !== "object" || Array.isArray(resource)) {
			throw new Error("Invalid skills/list resource: expected an object");
		}
		const item = resource as Record<string, unknown>;
		if (
			typeof item.uri !== "string" ||
			typeof item.digest !== "string" ||
			!/^sha256:[0-9a-f]{64}$/.test(item.digest) ||
			!Number.isSafeInteger(item.size) ||
			(item.size as number) < 0
		) {
			throw new Error(
				"Invalid skills/list resource: expected uri, sha256 digest, and non-negative byte size",
			);
		}
		return { uri: item.uri, digest: item.digest, size: item.size as number };
	});
	return { uri: entry.uri, frontmatter, resources };
}

export function parseDriftTool(value: unknown) {
	if (!isRecord(value) || typeof value.name !== "string" || !value.name) {
		throw new Error("Invalid tools/list entry: expected a tool name");
	}
	const { name, description } = value;
	if (description !== undefined && typeof description !== "string") {
		throw new Error("Invalid tools/list entry: expected a string description");
	}
	return { ...value, name, description };
}
