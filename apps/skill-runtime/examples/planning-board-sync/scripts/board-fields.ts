export const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export const normalize = (value) =>
	String(value || "")
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]/gu, "");

export function reconcileFields(base, remote, local) {
	const patch = {},
		conflicts = [];
	for (const key of Object.keys(remote)) {
		if (equal(remote[key], local[key])) continue;
		if (
			base &&
			!equal(local[key], base.local[key]) &&
			!equal(remote[key], base.remote[key])
		) {
			conflicts.push({ field: key, notion: remote[key], os: local[key] });
		} else patch[key] = remote[key];
	}
	return { patch, conflicts };
}
