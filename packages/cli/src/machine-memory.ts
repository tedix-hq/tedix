/** macOS free pages alone exclude reclaimable inactive and speculative pages. */
export function parseMacMemory(stats: string) {
	const pageSize = Number(stats.match(/page size of (\d+) bytes/)?.[1]);
	const bytes = (name: string) =>
		Number(stats.match(new RegExp(`Pages ${name}:\\s+(\\d+)`))?.[1]) * pageSize;
	const freeBytes = bytes("free");
	const inactiveBytes = bytes("inactive");
	const speculativeBytes = bytes("speculative");
	const availableBytes = freeBytes + inactiveBytes + speculativeBytes;
	if (!pageSize || !Number.isFinite(availableBytes)) return undefined;
	return { freeBytes, inactiveBytes, speculativeBytes, availableBytes };
}
