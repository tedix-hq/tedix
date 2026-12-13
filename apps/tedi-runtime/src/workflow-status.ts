import { releaseOnExit } from "./rpc-lifetime";

type StatusReader = Pick<WorkflowInstance, "status">;

/** Only the status string escapes. The caller still owns the instance. */
export async function readInstanceStatus(instance: StatusReader) {
	const result = await instance.status();
	using _result = releaseOnExit(result);
	return result.status;
}

export function isMissingWorkflowInstanceError(error: unknown): boolean {
	return error instanceof Error && /not[_ .]?found/i.test(error.message);
}

export async function readNativeWorkflowStatus(
	binding: { get(id: string): Promise<StatusReader> },
	id: string,
) {
	const instance = await binding.get(id);
	using _instance = releaseOnExit(instance);
	return await readInstanceStatus(instance);
}
