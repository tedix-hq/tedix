const MAX_GIT_V2_ADVERTISEMENT_BYTES = 64 * 1024;

export function gitTransportAuditMetadata(
	request: Request,
	response: Response,
) {
	const path = new URL(request.url).pathname.toLowerCase();
	const pathClass = path.endsWith("/info/refs")
		? "info_refs"
		: path.endsWith("/git-upload-pack")
			? "upload_pack"
			: path.endsWith("/git-receive-pack")
				? "receive_pack"
				: "other";
	const mime = response.headers
		.get("content-type")
		?.split(";", 1)[0]
		?.trim()
		.toLowerCase();
	const contentType = [
		"application/x-git-upload-pack-advertisement",
		"application/x-git-upload-pack-result",
		"application/x-git-receive-pack-advertisement",
		"application/x-git-receive-pack-result",
		"text/html",
		"application/json",
	].includes(mime ?? "")
		? mime
		: mime
			? "other"
			: "missing";
	const length = response.headers.get("content-length");
	const contentLength =
		length && /^\d{1,12}$/.test(length) ? Number(length) : null;
	const encoding = response.headers.get("content-encoding")?.toLowerCase();
	return {
		requestMethod:
			request.method === "GET" || request.method === "POST"
				? request.method
				: "other",
		pathClass,
		gitProtocolV2: request.headers.get("git-protocol") === "version=2",
		responseContentType: contentType,
		responseContentLength: contentLength,
		responseContentEncoding: ["gzip", "br", "identity"].includes(encoding ?? "")
			? encoding
			: encoding
				? "other"
				: "missing",
	};
}

function gitPacketLinesComplete(bytes: Uint8Array): boolean {
	let offset = 0;
	let finalFlush = false;
	while (offset + 4 <= bytes.length) {
		const prefix = String.fromCharCode(...bytes.subarray(offset, offset + 4));
		if (!/^[0-9a-fA-F]{4}$/.test(prefix)) return false;
		const packetLength = Number.parseInt(prefix, 16);
		offset += 4;
		if (packetLength === 0) {
			finalFlush = offset === bytes.length;
			continue;
		}
		if (packetLength < 4 || offset + packetLength - 4 > bytes.length)
			return false;
		offset += packetLength - 4;
		finalFlush = false;
	}
	return offset === bytes.length && finalFlush;
}

export async function readGitV2Advertisement(response: Response): Promise<{
	bytes: Uint8Array | null;
	length: number;
	framing: "valid" | "invalid" | "too_large" | "read_failed";
}> {
	if (!response.body) return { bytes: null, length: 0, framing: "invalid" };
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let length = 0;
	try {
		while (true) {
			const next = await reader.read();
			if (next.done) break;
			length += next.value.byteLength;
			if (length > MAX_GIT_V2_ADVERTISEMENT_BYTES) {
				await reader.cancel();
				return { bytes: null, length, framing: "too_large" };
			}
			chunks.push(next.value);
		}
	} catch {
		return { bytes: null, length, framing: "read_failed" };
	}
	const bytes = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	const complete = gitPacketLinesComplete(bytes);
	return {
		bytes: complete ? bytes : null,
		length,
		framing: complete ? "valid" : "invalid",
	};
}
