/** Tree-depth ceiling or subtree-height violation. */
export class CapabilityDepthError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CapabilityDepthError";
	}
}

/** Missing, cross-org, archived, or cyclic parent reference. */
export class CapabilityParentError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CapabilityParentError";
	}
}

/** Link target that does not exist or belongs to a different org. */
export class CapabilityLinkEntityError extends Error {
	readonly reason: "not_found" | "wrong_org";
	constructor(reason: "not_found" | "wrong_org", message: string) {
		super(message);
		this.name = "CapabilityLinkEntityError";
		this.reason = reason;
	}
}

/** An unpaged read would return more rows than its limit allows. */
export class CapabilityReadLimitError extends Error {
	readonly limit: number;
	constructor(what: string, limit: number) {
		super(
			`Organization has more than ${limit} ${what}; the read is refused instead of returning a partial result`,
		);
		this.name = "CapabilityReadLimitError";
		this.limit = limit;
	}
}

/** Most capabilities one tree or coverage read returns. */
export const MAX_CAPABILITY_READ_ROWS = 2000;
/** Most capability links one coverage read returns. */
export const MAX_CAPABILITY_LINK_READ_ROWS = 10000;

export function assertWithinReadLimit(
	rows: readonly unknown[],
	limit: number,
	what: string,
): void {
	if (rows.length > limit) throw new CapabilityReadLimitError(what, limit);
}
