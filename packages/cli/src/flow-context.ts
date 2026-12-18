import type { FlowOptions } from "./flow-options";
import type { TedixHomeClient } from "./home-client";
import type { ColorMode } from "./terminal";

/** Matches the `tedix work` convention: non-zero means the operation failed. */
export const FLOW_EXIT_FAIL = 2;

export interface FlowContext {
	client: Pick<TedixHomeClient, "runCode" | "runCodeWithDestructiveApproval">;
	color: ColorMode;
	json: boolean;
	workspace: string;
	flow: FlowOptions;
	/** Injected in tests so the watch loop does not actually sleep. */
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
}
