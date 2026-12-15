import { retainKernelToolResult } from "../../../services/kernel-tool-result-retention";
import { executeApprovedKernelWrite } from "./write-executor";

// The executor leg of the approved-write layer is indirected for tests: the
// real implementation makes the live MCP `tools/call`, so kernel-runtime tests
// stub it through `kernelRuntimeTestHooks.setKernelWriteExecutorForTest` (which
// delegates here). The real implementation is fail-soft.
let activeKernelWriteExecutor: typeof executeApprovedKernelWrite =
	executeApprovedKernelWrite;
let activeKernelToolResultRetainer: typeof retainKernelToolResult =
	retainKernelToolResult;

export function setKernelWriteExecutorForTest(
	fn: typeof executeApprovedKernelWrite | null,
): void {
	activeKernelWriteExecutor = fn ?? executeApprovedKernelWrite;
}

export function setKernelToolResultRetainerForTest(
	fn: typeof retainKernelToolResult | null,
): void {
	activeKernelToolResultRetainer = fn ?? retainKernelToolResult;
}

export function kernelWriteExecutor(): typeof executeApprovedKernelWrite {
	return activeKernelWriteExecutor;
}

export function kernelToolResultRetainer(): typeof retainKernelToolResult {
	return activeKernelToolResultRetainer;
}
