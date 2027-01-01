const prefix = "tedix:work-completion:v1:";

export function workCompletionKey(
	orgId: string,
	accountId: string,
	itemId: string,
) {
	return `${prefix}${encodeURIComponent(orgId)}:${encodeURIComponent(accountId)}:${itemId}`;
}

export function subscribeWorkCompletion(listener: () => void) {
	window.addEventListener("storage", listener);
	return () => window.removeEventListener("storage", listener);
}

export function readWorkCompletion(key: string | undefined): number | null {
	try {
		const version = key ? Number(localStorage.getItem(key)) : 0;
		return Number.isSafeInteger(version) && version > 0 ? version : null;
	} catch {
		return null;
	}
}

export function writeWorkCompletion(key: string, version: number | null) {
	if (version === null) localStorage.removeItem(key);
	else localStorage.setItem(key, String(version));
	// The native storage event only reaches other tabs.
	window.dispatchEvent(new StorageEvent("storage", { key }));
}

export function clearWorkCompletions() {
	try {
		for (const key of Object.keys(localStorage))
			if (key.startsWith(prefix)) writeWorkCompletion(key, null);
	} catch {
		// Storage can be disabled on this device.
	}
}
