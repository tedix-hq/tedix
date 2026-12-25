export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

const MAX_FAILURE_MESSAGE_BYTES = 4 * 1024;

/** Builds `${prefix}${output}` within 4 KB, keeping the end of the output. */
export function processFailureMessage(prefix: string, output: string): string {
	const encoder = new TextEncoder();
	const prefixBytes = encoder.encode(prefix);
	const outputBytes = encoder.encode(output);
	if (prefixBytes.length + outputBytes.length <= MAX_FAILURE_MESSAGE_BYTES) {
		return prefix + output;
	}
	const marker = "…";
	const budget =
		MAX_FAILURE_MESSAGE_BYTES -
		prefixBytes.length -
		encoder.encode(marker).length;
	let start = Math.max(0, outputBytes.length - budget);
	// Skip UTF-8 continuation bytes so the tail decodes cleanly.
	while (((outputBytes[start] ?? 0) & 0xc0) === 0x80) {
		start++;
	}
	return `${prefix}${marker}${new TextDecoder().decode(outputBytes.subarray(start))}`;
}
