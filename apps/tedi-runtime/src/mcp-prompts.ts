import type { createMcpServer } from "@tedix/mcp-shared/server";
import { artifactFileContent } from "./mcp-artifact-resources";
import type { AgentMcpTools } from "./mcp-mount";

/** Artifacts repo prefix that holds this tedi's MCP prompt files. */
const TEDI_PROMPTS_PREFIX = "prompts/";
/** Bounded listing size for prompt registration (one file = one prompt). */
const TEDI_PROMPT_LIST_LIMIT = 50;
/** Bounded head-read used only to derive prompts/list descriptions. */
const TEDI_PROMPT_DESCRIPTION_READ_CHARS = 600;
/** Cap on a derived prompt description (heading/first line, trimmed). */
const TEDI_PROMPT_DESCRIPTION_MAX_CHARS = 200;
/**
 * `prompts/<name>.md` → prompt name. Direct children only (no `/`), and the
 * name must be a host-safe slash-command token.
 */
const TEDI_PROMPT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface TediPromptDescriptor {
	/** Prompt name: the `prompts/` filename without its `.md` extension. */
	name: string;
	/** Full Artifacts repo path, e.g. `prompts/weekly-report.md`. */
	path: string;
}

/**
 * Derive prompt descriptors from an `artifact_list_files` result. Accepts both
 * the live DO shape (`files: string[]` of repo paths) and object entries
 * (`{ path }` / `{ name }`). One `prompts/<name>.md` file = one prompt.
 * Non-markdown files, nested directories, unsafe names, and duplicates are
 * skipped. Pure — exported for tests.
 */
export function deriveTediPromptDescriptors(
	listing: unknown,
): TediPromptDescriptor[] {
	const files = (listing as { files?: unknown } | null | undefined)?.files;
	if (!Array.isArray(files)) return [];
	const seen = new Set<string>();
	const descriptors: TediPromptDescriptor[] = [];
	for (const entry of files) {
		const record =
			entry && typeof entry === "object"
				? (entry as { path?: unknown; name?: unknown })
				: undefined;
		const path =
			typeof entry === "string"
				? entry
				: typeof record?.path === "string"
					? record.path
					: typeof record?.name === "string"
						? record.name
						: null;
		if (!path?.startsWith(TEDI_PROMPTS_PREFIX)) continue;
		const relative = path.slice(TEDI_PROMPTS_PREFIX.length);
		if (!relative.toLowerCase().endsWith(".md")) continue;
		const name = relative.slice(0, -".md".length);
		if (!TEDI_PROMPT_NAME_PATTERN.test(name)) continue;
		if (seen.has(name)) continue;
		seen.add(name);
		descriptors.push({ name, path });
		if (descriptors.length >= TEDI_PROMPT_LIST_LIMIT) break;
	}
	return descriptors;
}

/**
 * Prompt description from a prompt file body: the first markdown heading, or
 * the first non-empty line when the file has no heading; `fallback` when the
 * body is effectively empty.
 */
function tediPromptDescription(body: string, fallback: string): string {
	const lines = body.split(/\r?\n/);
	let firstLine: string | undefined;
	for (const rawLine of lines) {
		const line = rawLine.trim();
		if (!line) continue;
		const heading = /^#{1,6}\s+(.+)$/.exec(line);
		if (heading) return clampPromptDescription(heading[1]!.trim(), fallback);
		firstLine ??= line;
	}
	return firstLine ? clampPromptDescription(firstLine, fallback) : fallback;
}

function clampPromptDescription(text: string, fallback: string): string {
	if (!text) return fallback;
	return text.length > TEDI_PROMPT_DESCRIPTION_MAX_CHARS
		? `${text.slice(0, TEDI_PROMPT_DESCRIPTION_MAX_CHARS - 1)}…`
		: text;
}

/**
 * `prompts/get` payload for a prompt file body: exactly one user message whose
 * text is the file body.
 */
function tediPromptMessages(body: string): {
	messages: Array<{ role: "user"; content: { type: "text"; text: string } }>;
} {
	return {
		messages: [
			{ role: "user", content: { type: "text" as const, text: body } },
		],
	};
}

/**
 * Register this tedi's Artifacts-repo prompts (`prompts/*.md`) on the
 * per-request server. Only called when the SEP-2243 `Mcp-Method` header names
 * a prompts/* method, so the I/O stays bounded and off every other request:
 *
 * - one `listArtifactFiles` call (limit {@link TEDI_PROMPT_LIST_LIMIT});
 * - for `prompts/list` only, one bounded head-read per file to derive the
 *   description (first heading / first line);
 * - for `prompts/get`, no eager reads — the invoked prompt's callback reads
 *   its full body lazily (one read for the single requested prompt).
 *
 * Best-effort: a failed listing registers nothing (the constructor-installed
 * prompts capability still serves an empty list); a failed description read
 * falls back to the prompt name.
 */
export async function registerTediPrompts(
	server: ReturnType<typeof createMcpServer>,
	tools: Required<
		Pick<AgentMcpTools, "listArtifactFiles" | "readArtifactFile">
	>,
	mcpMethod: string,
): Promise<void> {
	let descriptors: TediPromptDescriptor[];
	try {
		descriptors = deriveTediPromptDescriptors(
			await tools.listArtifactFiles({
				prefix: TEDI_PROMPTS_PREFIX,
				limit: TEDI_PROMPT_LIST_LIMIT,
			}),
		);
	} catch {
		return;
	}
	const descriptions =
		mcpMethod === "prompts/get"
			? descriptors.map((descriptor) => descriptor.name)
			: await Promise.all(
					descriptors.map(async (descriptor) => {
						try {
							const body = artifactFileContent(
								await tools.readArtifactFile({
									path: descriptor.path,
									maxChars: TEDI_PROMPT_DESCRIPTION_READ_CHARS,
								}),
							);
							return body === null
								? descriptor.name
								: tediPromptDescription(body, descriptor.name);
						} catch {
							return descriptor.name;
						}
					}),
				);
	descriptors.forEach((descriptor, index) => {
		server.registerPrompt(
			descriptor.name,
			{ title: descriptor.name, description: descriptions[index] },
			async () => {
				const body = artifactFileContent(
					await tools.readArtifactFile({ path: descriptor.path }),
				);
				if (body === null) {
					throw new Error(
						`Prompt file ${descriptor.path} is unavailable in the Artifacts repo`,
					);
				}
				return {
					description: tediPromptDescription(body, descriptor.name),
					...tediPromptMessages(body),
				};
			},
		);
	});
}
