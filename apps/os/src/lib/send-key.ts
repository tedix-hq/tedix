/**
 * A key for one create request. Sending the same thing again after a lost
 * answer keeps the key, so the server returns what it already saved; anything
 * else, or a send after success, gets a new key.
 */
export function sendKeys() {
	let last: { sent: string; key: string } | undefined;
	return {
		keyed<T extends object>(input: T): T & { idempotencyKey: string } {
			const sent = JSON.stringify(input);
			if (last?.sent !== sent) last = { sent, key: crypto.randomUUID() };
			return { ...input, idempotencyKey: last.key };
		},
		saved() {
			last = undefined;
		},
	};
}
