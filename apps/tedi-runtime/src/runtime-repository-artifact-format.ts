import { ARTIFACT_WRITE_MAX_BYTES } from "./artifacts-contract";
import { normalizePortablePath } from "./portable-path";

export const ARTIFACT_READ_MAX_CHARS = 80_000;
export const ARTIFACT_COMMIT_MESSAGE_MAX_CHARS = 200;

export function formatArtifactFileList(
	repoFiles: readonly string[],
	prefix: string,
	limit: number,
) {
	const files = repoFiles
		.filter((path) => !prefix || path.startsWith(prefix))
		.slice(0, limit);
	return { files, truncated: repoFiles.length > files.length };
}

export function formatArtifactText(content: string, maxChars: number) {
	return {
		content: content.slice(0, maxChars),
		chars: content.length,
		truncated: content.length > maxChars,
	};
}

export function prepareArtifactWrite(input: {
	path?: string;
	content?: string;
	message?: string;
}) {
	const path = normalizePortablePath(input.path);
	if (!path)
		return { ok: false as const, error: "path must be a safe repo path" };

	const { content } = input;
	if (typeof content !== "string") {
		return { ok: false as const, error: "content must be a string" };
	}
	const bytes = new TextEncoder().encode(content).byteLength;
	if (bytes > ARTIFACT_WRITE_MAX_BYTES) {
		return { ok: false as const, error: "content too large" };
	}

	const subject = typeof input.message === "string" ? input.message.trim() : "";
	const message = subject
		? subject.slice(0, ARTIFACT_COMMIT_MESSAGE_MAX_CHARS)
		: `artifact_write_file: ${path}`;
	return { ok: true as const, path, content, bytes, message };
}
