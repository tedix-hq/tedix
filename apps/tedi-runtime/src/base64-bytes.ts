/**
 * Decode base64 into one preallocated buffer. `Uint8Array.from(atob(data), fn)`
 * first lists every character: a 5 MB image grew a V8 heap by ~180 MB, past a
 * Durable Object isolate's 128 MB limit.
 */
export function base64Bytes(data: string): Uint8Array<ArrayBuffer> {
	const binary = atob(data);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++)
		bytes[index] = binary.charCodeAt(index);
	return bytes;
}
