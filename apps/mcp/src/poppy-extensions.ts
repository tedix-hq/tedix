/** The extension versions this service offers personal agents. */
const SUPPORTED = { operations: "3", disclosures: "1", links: "1" } as const;
export type PoppyExtension = keyof typeof SUPPORTED;

/** One RFC 9651 bare item, by its own grammar, anchored at the read position. */
const STRING = /"((?:[\x20\x21\x23-\x5b\x5d-\x7e]|\\["\\])*)"/y;
const OTHER_ITEM =
	/(?:-?\d{1,12}\.\d{1,3}|-?\d{1,15}|\?[01]|:[A-Za-z0-9+/=]*:|@-?\d{1,15}|%"(?:[\x20\x21\x23\x24\x26-\x7e]|%[0-9a-f]{2})*"|[A-Za-z*][!#$%&'*+\-.^_`|~0-9A-Za-z:/]*)/y;
const KEY = /[a-z*][a-z0-9_\-.*]*/y;

/**
 * The extensions a request declares, from its `Poppy-Extensions` List of
 * Strings. A missing header, one that does not parse, and a version this
 * service does not offer all declare nothing.
 */
export function declaredPoppyExtensions(headers: Headers): PoppyExtension[] {
	const input = headers.get("Poppy-Extensions")?.trim();
	if (!input) return [];
	let at = 0;
	const read = (pattern: RegExp) => {
		pattern.lastIndex = at;
		const match = pattern.exec(input);
		if (match) at = pattern.lastIndex;
		return match;
	};
	const declared: PoppyExtension[] = [];
	for (;;) {
		const name = read(STRING)?.[1];
		if (name === undefined) return [];
		let version: string | undefined;
		while (read(/; */y)) {
			const key = read(KEY)?.[0];
			if (key === undefined) return [];
			let value: string | undefined;
			if (read(/=/y)) {
				value = read(STRING)?.[1];
				if (value === undefined && !read(OTHER_ITEM)) return [];
			}
			// The last value of a repeated parameter counts.
			if (key === "v") version = value;
		}
		if (
			Object.hasOwn(SUPPORTED, name) &&
			SUPPORTED[name as PoppyExtension] === version
		)
			declared.push(name as PoppyExtension);
		read(/[ \t]*/y);
		if (at === input.length) return declared;
		// A trailing comma, or anything but a comma, makes the list invalid.
		if (!read(/,[ \t]*/y) || at === input.length) return [];
	}
}
