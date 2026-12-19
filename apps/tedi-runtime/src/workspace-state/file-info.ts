// Derived from the MIT-licensed state API in Cloudflare Shell 0.4.3.
// Copyright (c) 2025 Cloudflare, Inc. See LICENSE in this directory.
import { createHash } from "node:crypto";
import type { StateFileDetection, StateHashOptions } from "./backend";

export function detectFile(
	path: string,
	bytes: Uint8Array,
): StateFileDetection {
	const extension = getExtension(path);
	const text = isLikelyText(bytes);
	const mime =
		MIME_BY_EXTENSION[extension ?? ""] ??
		(text ? "text/plain" : "application/octet-stream");
	return {
		mime,
		extension: extension ?? undefined,
		binary: !text,
		description: `${mime}${extension ? ` (${extension})` : ""}`,
	};
}

export function hashBytes(
	bytes: Uint8Array,
	options: StateHashOptions = {},
): string {
	const algorithm = options.algorithm ?? "sha256";
	return createHash(algorithm).update(bytes).digest("hex");
}

function getExtension(path: string): string | null {
	const idx = path.lastIndexOf(".");
	return idx === -1 ? null : path.slice(idx + 1).toLowerCase();
}

function isLikelyText(bytes: Uint8Array): boolean {
	for (const byte of bytes.subarray(0, Math.min(bytes.length, 512))) {
		if (byte === 0) return false;
		if (byte < 9) return false;
	}
	return true;
}

const MIME_BY_EXTENSION: Record<string, string> = {
	js: "application/javascript",
	ts: "application/typescript",
	json: "application/json",
	html: "text/html",
	css: "text/css",
	md: "text/markdown",
	txt: "text/plain",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	svg: "image/svg+xml",
	tar: "application/x-tar",
	gz: "application/gzip",
};
