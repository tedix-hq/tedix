export async function boundedText(response: Response): Promise<string> {
	if (!response.body) throw new Error("Empty response body");
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let text = "";
	let size = 0;
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) return text + decoder.decode();
			size += chunk.value.byteLength;
			if (size > 1_000_000)
				throw new Error("Response body exceeds probe budget");
			text += decoder.decode(chunk.value, { stream: true });
		}
	} finally {
		await reader.cancel();
	}
}
