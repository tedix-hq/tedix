/** Chromium can reject a clipboard read even after granting permission. */
export function followClipboardReads(report: () => void) {
	const clipboard = globalThis.Clipboard?.prototype;
	if (!clipboard) return;
	function observe<Args extends unknown[], T>(
		read: (...args: Args) => Promise<T>,
	) {
		return new Proxy(read, {
			async apply(target, self, args) {
				try {
					return await Reflect.apply(target, self, args);
				} catch (error) {
					if (error instanceof DOMException && error.name === "NotAllowedError")
						report();
					throw error;
				}
			},
		});
	}
	clipboard.read = observe(clipboard.read);
	clipboard.readText = observe(clipboard.readText);
}
