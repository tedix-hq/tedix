// Derived from the MIT-licensed state API in Cloudflare Shell 0.4.3.
// Copyright (c) 2025 Cloudflare, Inc. See LICENSE in this directory.
import type { StateArchiveEntry } from "./backend";
import { decodeText, encodeText } from "./search-replace";

export async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
	return transformBytes(bytes, new CompressionStream("gzip"));
}

export async function gunzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
	return transformBytes(bytes, new DecompressionStream("gzip"));
}

export function buildTar(entries: Array<TarInputEntry>): Uint8Array {
	const chunks: Uint8Array[] = [];
	for (const entry of entries) {
		const header = createTarHeader(entry);
		chunks.push(header);
		if (entry.type === "file") {
			chunks.push(entry.bytes);
			const remainder = entry.bytes.byteLength % 512;
			if (remainder !== 0) {
				chunks.push(new Uint8Array(512 - remainder));
			}
		}
	}
	chunks.push(new Uint8Array(1024));
	return concatBytes(chunks);
}

export function listTar(bytes: Uint8Array): StateArchiveEntry[] {
	return parseTar(bytes)
		.map((entry) => ({
			path: entry.path,
			type: entry.type,
			size: entry.size,
		}))
		.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function extractTar(
	bytes: Uint8Array,
): Array<{ path: string; type: "file" | "directory"; bytes?: Uint8Array }> {
	return parseTar(bytes).map((entry) =>
		entry.type === "file"
			? { path: entry.path, type: entry.type, bytes: entry.bytes }
			: { path: entry.path, type: entry.type },
	);
}

export type TarInputEntry =
	| {
			path: string;
			type: "directory";
	  }
	| {
			path: string;
			type: "file";
			bytes: Uint8Array;
	  };

async function transformBytes(
	bytes: Uint8Array,
	stream: CompressionStream | DecompressionStream,
): Promise<Uint8Array> {
	const input = new Blob([new Uint8Array(bytes)]).stream();
	const transformed = input.pipeThrough(stream);
	const chunks: Uint8Array[] = [];
	const reader = transformed.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
	}
	return concatBytes(chunks);
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
	const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

function createTarHeader(entry: TarInputEntry): Uint8Array {
	const header = new Uint8Array(512);
	writeAscii(header, 0, 100, entry.path);
	writeOctal(header, 100, 8, entry.type === "directory" ? 0o755 : 0o644);
	writeOctal(header, 108, 8, 0);
	writeOctal(header, 116, 8, 0);
	writeOctal(
		header,
		124,
		12,
		entry.type === "file" ? entry.bytes.byteLength : 0,
	);
	writeOctal(header, 136, 12, Math.floor(Date.now() / 1000));
	for (let i = 148; i < 156; i++) header[i] = 32;
	header[156] =
		entry.type === "directory" ? "5".charCodeAt(0) : "0".charCodeAt(0);
	writeAscii(header, 257, 6, "ustar");
	writeAscii(header, 263, 2, "00");
	const checksum = header.reduce((sum, value) => sum + value, 0);
	writeOctal(header, 148, 8, checksum);
	return header;
}

function parseTar(bytes: Uint8Array): Array<{
	path: string;
	type: "file" | "directory";
	size: number;
	bytes: Uint8Array;
}> {
	const entries: Array<{
		path: string;
		type: "file" | "directory";
		size: number;
		bytes: Uint8Array;
	}> = [];
	let offset = 0;
	while (offset + 512 <= bytes.byteLength) {
		const header = bytes.subarray(offset, offset + 512);
		if (header.every((byte) => byte === 0)) break;
		const path = readAscii(header, 0, 100);
		const size = readOctal(header, 124, 12);
		const typeFlag = String.fromCharCode(header[156] || 48);
		const type = typeFlag === "5" ? "directory" : "file";
		offset += 512;
		const body = bytes.subarray(offset, offset + size);
		entries.push({
			path,
			type,
			size,
			bytes: new Uint8Array(body),
		});
		offset += Math.ceil(size / 512) * 512;
	}
	return entries;
}

function writeAscii(
	buffer: Uint8Array,
	offset: number,
	length: number,
	value: string,
): void {
	const bytes = encodeText(value);
	buffer.set(bytes.subarray(0, length), offset);
}

function writeOctal(
	buffer: Uint8Array,
	offset: number,
	length: number,
	value: number,
): void {
	const str = value.toString(8).padStart(length - 2, "0") + "\0 ";
	writeAscii(buffer, offset, length, str);
}

function readAscii(buffer: Uint8Array, offset: number, length: number): string {
	const value = decodeText(buffer.subarray(offset, offset + length));
	return value.split("\u0000", 1)[0]!.trim();
}

function readOctal(buffer: Uint8Array, offset: number, length: number): number {
	const text = readAscii(buffer, offset, length).trim();
	return text ? Number.parseInt(text, 8) : 0;
}
