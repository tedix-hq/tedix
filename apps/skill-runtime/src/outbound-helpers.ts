/** Suffix match — `host === suffix` or `host` ends with `.${suffix}`. */
export function hostMatches(host: string, suffix: string): boolean {
	return host === suffix || host.endsWith(`.${suffix}`);
}

export function bytesToBase64(bytes: Uint8Array): string {
	let encoded = "";
	const chunkSize = 32_768;
	for (let offset = 0; offset < bytes.length; offset += chunkSize) {
		encoded += String.fromCharCode(
			...bytes.subarray(offset, offset + chunkSize),
		);
	}
	return btoa(encoded);
}

export function base64ToBytes(value: string): Uint8Array {
	const binary = atob(value);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++)
		bytes[index] = binary.charCodeAt(index);
	return bytes;
}

export function videoAssetKey(organizationId: string, assetId: string): string {
	return `video-assets/${organizationId}/${assetId}/source.mp4`;
}

export async function fetchHttpOnly(request: Request): Promise<Response> {
	const response = await fetch(request);
	if (!response.webSocket) return response;
	try {
		response.webSocket.close(1000, "workflow socket disabled");
	} catch {}
	throw new Error(
		"WORKFLOW_WEBSOCKET_DISABLED: streaming socket lifetimes cannot be bounded by a durable workflow step",
	);
}
