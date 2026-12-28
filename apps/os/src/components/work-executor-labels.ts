/** A run's state in plain words, never the stored enum names. */
export function workRunStateLabel(run: {
	runtimeState: string;
	outcome?: string | null;
}): string {
	switch (run.outcome) {
		case "succeeded":
			return "Succeeded";
		case "landed_unverified":
			return "Change saved, not checked yet";
		case "waiting_on_user":
			return "Waiting on your answer";
		case "failed":
			return "Failed";
		case "rejected":
			return "Rejected";
		case "cancelled":
			return "Stopped";
		case "expired":
			return "Stopped reporting";
	}
	switch (run.runtimeState) {
		case "queued":
			return "Queued";
		case "running":
			return "Running";
		case "waiting":
			return "Waiting";
		case "retrying":
			return "Retrying";
		default:
			return "Finished";
	}
}
