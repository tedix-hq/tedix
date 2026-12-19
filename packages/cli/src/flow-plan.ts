import { parseSkillFrontmatter } from "@tedix/api-contract/utils/skill-frontmatter";

/**
 * The manifest half of a plan file.
 *
 * Kept as raw YAML lines rather than parsed structure: the platform validator
 * is authoritative for manifest shape, and re-implementing a YAML parser here
 * would only add a second, weaker opinion that drifts. The CLI's job is to
 * move the block into SKILL.md frontmatter intact.
 */
interface PlanManifest {
	name?: string;
	description?: string;
	/** Raw YAML body, verbatim, minus any `name:`/`description:` scalars. */
	yaml: string;
}

export interface Plan {
	source: string;
	manifest: PlanManifest;
}

/** Leading `/* tedix ... *\/` block. Anchored: only the FIRST block counts. */
const MANIFEST_BLOCK_RE = /^\s*\/\*\s*tedix\s*\n([\s\S]*?)\*\//;

/**
 * Split a plan file into workflow source and manifest YAML.
 *
 * The manifest block is left in the source verbatim. It is a comment, so it
 * costs nothing at runtime, and stripping it would make the stored revision
 * differ from the file the agent wrote — which is exactly the drift the
 * revision-pinning machinery exists to make visible.
 */
export function parsePlan(text: string): Plan {
	const match = text.match(MANIFEST_BLOCK_RE);
	if (!match) {
		throw new Error(
			"plan file has no leading `/* tedix ... */` manifest block — an automation " +
				"needs a capability manifest (see `tedix flow --help`)",
		);
	}
	const body = match[1] ?? "";
	const lines = body.split("\n");
	let name: string | undefined;
	let description: string | undefined;
	const rest: string[] = [];
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]!;
		const scalar = line.match(/^(name|description):\s*(.*)\r?$/);
		// Only top-level (unindented) scalars are the skill's own identity; an
		// indented `name:` belongs to a nested manifest structure and must pass
		// through untouched.
		if (scalar) {
			const rawValue = (scalar[2] ?? "").trim();
			let value = rawValue.replace(/^["']|["']$/g, "");
			if (/^[|>]/.test(rawValue)) {
				const start = index;
				while (
					index + 1 < lines.length &&
					/^(?:\s*$|[ \t])/.test(lines[index + 1]!)
				) {
					index++;
				}
				const yaml =
					lines.slice(start, index + 1).join("\n") +
					(index + 1 < lines.length ? "\n" : "");
				const parsed = parseSkillFrontmatter(`---\n${yaml}\n---\n`);
				const decoded = parsed?.[scalar[1]!];
				if (typeof decoded !== "string") {
					throw new Error(`invalid ${scalar[1]} block scalar in plan manifest`);
				}
				value = decoded;
			}
			if (scalar[1] === "name") name = value || undefined;
			else description = value || undefined;
			continue;
		}
		rest.push(line);
	}
	return {
		source: text,
		manifest: {
			...(name ? { name } : {}),
			...(description ? { description } : {}),
			yaml: rest.join("\n").replace(/[\r\n]+$/, ""),
		},
	};
}

/**
 * Render SKILL.md for an ephemeral flow.
 *
 * The `capabilities:` block must survive into stored content verbatim — that is
 * the manifest the runtime enforces `env.MCP` against. Everything else here is
 * human-facing framing for the review surfaces a draft may later reach.
 */
export function renderSkillMd(
	manifest: PlanManifest,
	title: string,
	description: string,
): string {
	const body = manifest.yaml.trim();
	return [
		"---",
		`name: ${JSON.stringify(title)}`,
		`description: ${JSON.stringify(description)}`,
		...(body ? [body] : []),
		"---",
		"",
		`# ${title}`,
		"",
		description,
		"",
		"## Provenance",
		"",
		"Authored by an external coding agent via `tedix flow run`. This is an",
		"ephemeral draft: it executes explicitly, never fires on a schedule, and",
		"auto-archives after 14 days without use. Promotion to the baseline org",
		"library goes through the ordinary governed path, not through this verb.",
		"",
	].join("\n");
}
