/**
 * The retained Work fence for a run. Written once and never rewritten: a
 * replacement Attempt is never new authority for the same run, even after a
 * failed heartbeat.
 */
export const delegatedWorkLeaseKey = (runId: string) => `worklease:${runId}`;

/**
 * Present exactly while renewal is owed. Its absence is the release signal,
 * so a stray alarm after release cannot heartbeat the Attempt.
 */
export const delegatedWorkLeaseRenewalKey = (runId: string) =>
	`workleaserenew:${runId}`;

export const delegatedWorkLeaseTerminalKey = (runId: string) =>
	`workleaseterminal:${runId}`;
