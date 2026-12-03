/**
 * Work `requiredCapabilities` come from several writers: org capability slugs
 * (kebab-case, `/^[a-z0-9][a-z0-9-]*$/`), capability ids, and Check verdicts
 * that name a missing ability in snake_case or dotted form such as
 * `ci_run_read` or `production.read`. Compare them on one key so linking the
 * org capability `ci-run-read` satisfies a Work that requires `ci_run_read`.
 *
 * Keep this identical to the `work_admission_insert_guard` and
 * `work_attempt_admission_insert_guard` triggers, which compare
 * `lower(replace(replace(replace(replace(v,'_','-'),'.','-'),':','-'),' ','-'))`.
 */
export function capabilityMatchKey(value: string): string {
	return value
		.replace(/[A-Z]/g, (c) => c.toLowerCase())
		.replace(/[_.: ]/g, "-");
}

/** Match keys for the capabilities an executor or org has. */
export function capabilityKeys(available: Iterable<string>): Set<string> {
	const keys = new Set<string>();
	for (const value of available) keys.add(capabilityMatchKey(value));
	return keys;
}

/** The first required capability with no match in `keys` from `capabilityKeys`. */
export function findMissingCapability(
	required: readonly string[],
	keys: ReadonlySet<string>,
): string | undefined {
	return required.find((value) => !keys.has(capabilityMatchKey(value)));
}
