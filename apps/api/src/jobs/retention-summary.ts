export interface WorkGraphStewardSummary {
	orgs: number;
	duplicateLinks: number;
	flags: number;
	idleAccepted: number;
	expiredAttempts: number;
	errors: number;
}

export function formatWorkGraphStewardSummary(
	summary: WorkGraphStewardSummary,
): string {
	return `[Scheduled] Work-graph steward: orgs=${summary.orgs} dupLinks=${summary.duplicateLinks} flags=${summary.flags} idleAccepted=${summary.idleAccepted} expiredAttempts=${summary.expiredAttempts} errors=${summary.errors}`;
}

export async function withTimeout<T>(
	work: Promise<T>,
	ms: number,
): Promise<{ value: T } | "timeout"> {
	// A step left behind may still reject; that must not become unhandled.
	work.catch(() => {});
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work.then((value) => ({ value })),
			new Promise<"timeout">((resolve) => {
				timer = setTimeout(() => resolve("timeout"), Math.max(0, ms));
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}
