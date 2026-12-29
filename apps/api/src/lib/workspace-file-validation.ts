import { base64UrlEncode } from "@tedix/auth/utils";
import { deriveHkdfHmacKey, hmacSha256 } from "@tedix/worker-kit/crypto";
import {
	WORKSPACE_FILE_PART_BYTES,
	WORKSPACE_FILE_AUDIO_TYPES,
	WORKSPACE_FILE_IMAGE_TYPES,
	WORKSPACE_FILE_VIDEO_TYPES,
	workspaceMediaTypeFromFilename,
} from "@tedix/api-contract/schemas/workspace-files";

export function validatedWorkspaceFileMime(
	file: { mimeType: string; filename: string },
	prefix: Uint8Array,
) {
	const claimed = file.mimeType.toLowerCase();
	const candidate =
		claimed === "application/octet-stream"
			? (workspaceMediaTypeFromFilename(file.filename) ?? claimed)
			: claimed;
	return workspaceFileMimeMatches(candidate, prefix)
		? candidate
		: "application/octet-stream";
}

export async function workspaceFileSignature(
	secret: string,
	action: string,
	org: string,
	workspace: string,
	resource: string,
	exp: number,
) {
	const key = await deriveHkdfHmacKey(secret, "tedix-workspace-file:v1");
	return base64UrlEncode(
		await hmacSha256(
			key,
			JSON.stringify([action, org, workspace, resource, exp]),
		),
	);
}

export async function verifyWorkspaceFileSignature(
	secret: string,
	action: string,
	org: string,
	workspace: string,
	resource: string,
	url: URL,
) {
	const exp = Number(url.searchParams.get("exp"));
	if (
		!Number.isSafeInteger(exp) ||
		exp * 1000 <= Date.now() ||
		exp * 1000 > Date.now() + 900_000
	)
		return false;
	const expected = await workspaceFileSignature(
		secret,
		action,
		org,
		workspace,
		resource,
		exp,
	);
	const sig = url.searchParams.get("sig") ?? "";
	if (sig.length !== expected.length) return false;
	let diff = 0;
	for (let i = 0; i < sig.length; i++)
		diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
	return diff === 0;
}

export function workspaceFilePartSize(size: number, part: number) {
	const count = Math.ceil(size / WORKSPACE_FILE_PART_BYTES);
	return Number.isInteger(part) && part >= 1 && part <= count
		? Math.min(
				WORKSPACE_FILE_PART_BYTES,
				size - (part - 1) * WORKSPACE_FILE_PART_BYTES,
			)
		: null;
}

/** Active content is download-only, even when the uploaded MIME claims otherwise. */
export function workspaceFileInlineMime(mime: string) {
	return [
		...WORKSPACE_FILE_VIDEO_TYPES,
		...WORKSPACE_FILE_IMAGE_TYPES,
		...WORKSPACE_FILE_AUDIO_TYPES,
		"application/pdf",
	].includes(mime)
		? mime
		: null;
}

/** Check only the bounded prefix; unknown or truncated signatures fail closed. */
export function workspaceFileMimeMatches(mime: string, bytes: Uint8Array) {
	const matches = (signature: number[], offset = 0) =>
		signature.every((byte, index) => bytes[offset + index] === byte);
	const text = (offset: number, length: number) =>
		String.fromCharCode(...bytes.subarray(offset, offset + length));
	switch (mime) {
		case "application/pdf":
			return text(0, 5) === "%PDF-";
		case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
		case "application/vnd.ms-excel.sheet.macroenabled.12":
		case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
		case "application/vnd.openxmlformats-officedocument.presentationml.presentation":
			return matches([80, 75, 3, 4]);
		case "text/csv":
		case "text/tab-separated-values":
		// Text has no signature; a zero byte in the start rules it out. Markup
		// and script types stay unconfirmed: those files are read as text by name.
		case "text/plain":
		case "text/markdown":
		case "text/x-markdown":
		case "application/json":
		case "application/yaml":
		case "application/x-yaml":
		case "text/yaml":
		case "application/toml":
			return bytes.length > 0 && !bytes.includes(0);
		case "image/png":
			return matches([137, 80, 78, 71, 13, 10, 26, 10]);
		case "image/jpeg":
			return matches([255, 216, 255]);
		case "image/gif":
			return ["GIF87a", "GIF89a"].includes(text(0, 6));
		case "image/webp":
			return text(0, 4) === "RIFF" && text(8, 4) === "WEBP";
		case "audio/mpeg":
			return (
				(bytes.length >= 10 && text(0, 3) === "ID3") ||
				(bytes.length >= 4 &&
					bytes[0] === 0xff &&
					(bytes[1]! & 0xe0) === 0xe0 &&
					(bytes[1]! & 0x06) !== 0 &&
					![0, 15].includes(bytes[2]! >> 4))
			);
		case "audio/aac":
			return (
				bytes.length >= 7 && bytes[0] === 0xff && (bytes[1]! & 0xf6) === 0xf0
			);
		case "audio/wav":
		case "audio/x-wav":
		case "audio/wave":
		case "audio/vnd.wave":
			return text(0, 4) === "RIFF" && text(8, 4) === "WAVE";
		case "audio/ogg":
			return bytes.length >= 27 && text(0, 5) === "OggS\0";
		case "audio/flac":
		case "audio/x-flac":
			return text(0, 4) === "fLaC";
		case "audio/webm":
		case "video/webm":
			return (
				matches([26, 69, 223, 163]) &&
				bytes.some((_, index) =>
					matches([66, 130, 132, 119, 101, 98, 109], index),
				)
			);
		case "audio/mp4":
		case "audio/x-m4a":
		case "video/mp4":
		case "video/quicktime":
		case "image/avif": {
			if (bytes.length < 16 || text(4, 4) !== "ftyp") return false;
			const size = new DataView(
				bytes.buffer,
				bytes.byteOffset,
				bytes.byteLength,
			).getUint32(0);
			if (size < 16 || size > bytes.length || size % 4 !== 0) return false;
			const brand = text(8, 4);
			if (mime === "video/quicktime") return brand === "qt  ";
			if (mime === "audio/mp4" || mime === "audio/x-m4a")
				return ["M4A ", "isom", "iso2", "mp41", "mp42"].includes(brand);
			if (mime === "image/avif") return ["avif", "avis"].includes(brand);
			return ["isom", "iso2", "mp41", "mp42", "avc1", "M4V ", "dash"].includes(
				brand,
			);
		}
		default:
			return false;
	}
}
