import type { ProviderApprovalDecision } from "./lane-provider-approval-response";
import { stepText } from "./lane-step-text";

export function parseCodexProviderApprovalRequest(
	method: string,
	params: Record<string, unknown>,
): {
	summary: string;
	toCodexResult: (
		decision: ProviderApprovalDecision,
	) => Record<string, unknown>;
} | null {
	if (
		method === "item/commandExecution/requestApproval" ||
		method === "execCommandApproval"
	) {
		const command = Array.isArray(params.command)
			? params.command.filter((part) => typeof part === "string").join(" ")
			: typeof params.command === "string"
				? params.command
				: typeof params.reason === "string"
					? params.reason
					: "Run command";
		return {
			summary: stepText(command, 350) || "Run command",
			toCodexResult: (decision) => ({
				decision: decision === "approve" ? "accept" : "decline",
			}),
		};
	}
	if (
		method === "item/fileChange/requestApproval" ||
		method === "applyPatchApproval"
	) {
		const reason =
			typeof params.reason === "string"
				? params.reason
				: typeof params.path === "string"
					? `Modify ${params.path}`
					: "Apply file change";
		return {
			summary: stepText(reason, 350) || "Apply file change",
			toCodexResult: (decision) => ({
				decision: decision === "approve" ? "accept" : "decline",
			}),
		};
	}
	return null;
}
