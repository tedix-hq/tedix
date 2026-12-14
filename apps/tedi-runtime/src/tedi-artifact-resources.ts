import {
	registerResources,
	registerResourceTemplates,
} from "@tedix/mcp-shared/resources";
import type { createMcpServer } from "@tedix/mcp-shared/server";
import type { AgentMcpTools } from "./mcp-mount";

/**
 * Extract the UTF-8 body from an `artifact_read_file` result, or null when
 * the read failed or returned no content.
 */
export function artifactFileContent(result: unknown): string | null {
	if (!result || typeof result !== "object") return null;
	const record = result as { ok?: unknown; content?: unknown };
	if (record.ok === false) return null;
	return typeof record.content === "string" ? record.content : null;
}

/** URI prefix for this tedi's Artifacts-repo files exposed as MCP resources. */
const TEDI_ARTIFACT_URI_PREFIX = "artifact:///";
/** RFC 6570 template resolving any Artifacts repo path to a resource URI. */
const TEDI_ARTIFACT_URI_TEMPLATE = "artifact:///{+file_path}";
/** Bounded listing size for resources/list (one file = one resource). */
const TEDI_ARTIFACT_RESOURCE_LIST_LIMIT = 200;

export interface TediArtifactResourceDescriptor {
	/** Full Artifacts repo path, e.g. `memory/MEMORY.md` or `repo/src/index.ts`. */
	path: string;
	/** Resource URI: {@link TEDI_ARTIFACT_URI_PREFIX} + path. */
	uri: string;
	/** MIME type derived from the path extension. */
	mimeType: string;
}

/**
 * MIME type for an Artifacts repo path — the local mirror of the edge's
 * `skillFileMimeType` mapping (apps/mcp tool-registration.ts). Pure — exported
 * for tests.
 */
export function artifactResourceMimeType(path: string): string {
	const lower = path.toLowerCase();
	if (lower.endsWith(".md")) return "text/markdown";
	if (lower.endsWith(".json")) return "application/json";
	if (lower.endsWith(".yaml") || lower.endsWith(".yml"))
		return "application/yaml";
	if (lower.endsWith(".sh")) return "text/x-shellscript";
	if (lower.endsWith(".py")) return "text/x-python";
	if (lower.endsWith(".js") || lower.endsWith(".ts")) return "text/javascript";
	return "text/plain";
}

/**
 * Derive resource descriptors from an `artifact_list_files` result. Accepts
 * both the live DO shape (`files: string[]` of repo paths) and object entries
 * (`{ path }` / `{ name }`). Every listed path becomes a resource — including
 * `.r2/` notes and `repo/` files — with no filtering beyond deduplication and
 * the {@link TEDI_ARTIFACT_RESOURCE_LIST_LIMIT} cap. Pure — exported for tests.
 */
export function deriveTediArtifactResourceDescriptors(
	listing: unknown,
): TediArtifactResourceDescriptor[] {
	const files = (listing as { files?: unknown } | null | undefined)?.files;
	if (!Array.isArray(files)) return [];
	const seen = new Set<string>();
	const descriptors: TediArtifactResourceDescriptor[] = [];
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
		if (!path) continue;
		if (seen.has(path)) continue;
		seen.add(path);
		descriptors.push({
			path,
			uri: `${TEDI_ARTIFACT_URI_PREFIX}${path}`,
			mimeType: artifactResourceMimeType(path),
		});
		if (descriptors.length >= TEDI_ARTIFACT_RESOURCE_LIST_LIMIT) break;
	}
	return descriptors;
}

/**
 * resources/read envelope for one Artifacts repo file: lazy single read via
 * `artifact_read_file`. A missing/unreadable file fails loudly, naming the
 * path (mirrors the edge's resourceNotFound semantics — that helper lives in
 * apps/mcp and is not importable here). Exported for tests.
 */
export async function readTediArtifactResource(
	tools: Required<Pick<AgentMcpTools, "readArtifactFile">>,
	path: string,
	uri: string,
): Promise<{
	contents: Array<{ uri: string; mimeType: string; text: string }>;
}> {
	const body = artifactFileContent(await tools.readArtifactFile({ path }));
	if (body === null) {
		throw new Error(
			`Artifact file ${path} is unavailable in the Artifacts repo`,
		);
	}
	return {
		contents: [{ uri, mimeType: artifactResourceMimeType(path), text: body }],
	};
}

/**
 * Register this tedi's Artifacts-repo files as MCP resources on the
 * per-request server. Only called when the SEP-2243 `Mcp-Method`
 * header names a resources/* method, so the I/O stays bounded and off every
 * other request:
 *
 * - the `artifact:///{+file_path}` ResourceTemplate always registers with NO
 *   I/O — it serves resources/templates/list and lets resources/read resolve
 *   any repo path, listed or not, via one lazy `readArtifactFile`;
 * - for `resources/list` only, one `listArtifactFiles` call (limit
 *   {@link TEDI_ARTIFACT_RESOURCE_LIST_LIMIT}) registers each listed path as a
 *   static resource whose name/description is the path — no per-file reads.
 *
 * Best-effort: a failed listing registers only the template (the
 * constructor-installed resources capability still serves an empty list).
 */
export async function registerTediArtifactResources(
	server: ReturnType<typeof createMcpServer>,
	tools: Required<
		Pick<AgentMcpTools, "listArtifactFiles" | "readArtifactFile">
	>,
	mcpMethod: string,
): Promise<void> {
	registerResourceTemplates(server, [
		{
			id: "tedi-artifact-file",
			uriTemplate: TEDI_ARTIFACT_URI_TEMPLATE,
			description:
				"Any UTF-8 text file in this tedi's canonical Artifacts repo. URI: artifact:///{+file_path}",
			handler: async (uri, variables) => {
				const raw = variables.file_path;
				const path = Array.isArray(raw) ? raw.join("/") : String(raw ?? "");
				return readTediArtifactResource(tools, path, uri.toString());
			},
		},
	]);
	if (mcpMethod !== "resources/list") return;
	let descriptors: TediArtifactResourceDescriptor[];
	try {
		descriptors = deriveTediArtifactResourceDescriptors(
			await tools.listArtifactFiles({
				limit: TEDI_ARTIFACT_RESOURCE_LIST_LIMIT,
			}),
		);
	} catch {
		return;
	}
	registerResources(
		server,
		descriptors.map((descriptor) => ({
			id: descriptor.path,
			uri: descriptor.uri,
			// Path-derived description: resources/list must not read file bodies.
			description: descriptor.path,
			mimeType: descriptor.mimeType,
			handler: () =>
				readTediArtifactResource(tools, descriptor.path, descriptor.uri),
		})),
	);
}
