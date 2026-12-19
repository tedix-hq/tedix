const COMMAND_TIMEOUT_MS = 10_000;

export type CheckpointExecResult = {
	exitCode: number;
	stdout: string;
	stderr: string;
};

export type LockedCheckpointNative = {
	exec(
		command: string,
		options?: { timeout?: number },
	): Promise<CheckpointExecResult>;
	writeFile(path: string, content: string): Promise<void>;
};

/** exec owns the native checkout lock for its complete finite transaction and
 * revalidates authority after acquisition. writeFile only stages unique scratch
 * inputs outside the checkout; it never grants authority to modify repository files. */
export type WithLockedCheckpoint = <T>(
	operation: (native: LockedCheckpointNative) => Promise<T>,
) => Promise<T>;

export function quote(value: string): string {
	return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export async function execCheckpointCommand(
	native: LockedCheckpointNative,
	command: string,
): Promise<string> {
	const result = await native.exec(`bash -c ${quote(command)}`, {
		timeout: COMMAND_TIMEOUT_MS,
	});
	if (result.exitCode !== 0)
		throw new Error(
			result.stderr || `checkpoint command exited ${result.exitCode}`,
		);
	return result.stdout;
}
