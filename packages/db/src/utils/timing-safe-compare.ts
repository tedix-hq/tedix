/** Compare the UTF-8 bytes without returning early on a mismatch. */
export function timingSafeCompare(a: string, b: string): boolean {
	const encoder = new TextEncoder();
	const aBytes = encoder.encode(a);
	const bBytes = encoder.encode(b);
	const lengthsDiffer = aBytes.byteLength !== bBytes.byteLength;
	const maxLength = Math.max(aBytes.byteLength, bBytes.byteLength);

	let result = 0;
	for (let i = 0; i < maxLength; i++) {
		const aByte = i < aBytes.byteLength ? aBytes[i]! : 0;
		const bByte = i < bBytes.byteLength ? bBytes[i]! : 0;
		result |= aByte ^ bByte;
	}
	return !lengthsDiffer && result === 0;
}
