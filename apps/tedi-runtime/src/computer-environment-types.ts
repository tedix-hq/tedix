export interface ComputerEnvironment {
	leaseId: string;
	workstationId?: string;
	cwd: string;
	preparation: "shell" | "repository";
	ready: boolean;
	checkedAt?: number;
	/** When this task acquired the lease; how long a cold start has had. */
	openedAt?: number;
	/** One bounded preparation window after a previously ready native body is revalidated. */
	revalidationStartedAt?: number;
	/** Stable within this acquisition until native refresh has proved ready. */
	revalidationId?: string;
}

export interface ComputerEnvironmentStore {
	get<T>(key: string): Promise<T | undefined>;
	put<T>(key: string, value: T): Promise<unknown>;
	delete(key: string): Promise<unknown>;
}

export interface AcquisitionWorkAuthority {
	workItemId: string;
	attemptId: string;
	tediId: string;
}

export interface ComputerEnvironmentActions {
	open(
		preparation: ComputerEnvironment["preparation"],
		executionId: string,
		work: AcquisitionWorkAuthority | null,
		confirmed?: (receipt: unknown) => Promise<void>,
	): Promise<unknown>;
	close(environment: ComputerEnvironment): Promise<unknown>;
	status(
		environment: ComputerEnvironment,
		timeoutMs?: number,
		/** Existing selections need active same-lease reconciliation, not old D1 readiness. */
		refreshNative?: boolean,
	): Promise<unknown>;
	files(
		environment: ComputerEnvironment,
		operation: string,
		input: Record<string, unknown>,
	): Promise<unknown>;
	start(
		environment: ComputerEnvironment,
		input: {
			command: string;
			cwd: string;
			processId: string;
			timeoutMs?: number;
		},
	): Promise<unknown>;
	read(environment: ComputerEnvironment, id: string): Promise<unknown>;
	wait(
		environment: ComputerEnvironment,
		id: string,
		timeoutMs: number,
	): Promise<unknown>;
	cancel(environment: ComputerEnvironment, id: string): Promise<unknown>;
	devServer?(
		environment: ComputerEnvironment,
		input: { command: string; port: number; processId: string },
	): Promise<unknown>;
}
