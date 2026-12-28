import { nativeThreads } from "@tedix/api-contract/utils/session-destinations";
/** Keep the launch receipt usable outside the machine that ran the CLI. */
export async function t3CommandReceipt(command: string, output: string) {
	if (
		!/^t3\s+thread\s+start\s/.test(command) ||
		!/\s--json(?:\s|$)/.test(command) ||
		command.includes("--base-dir")
	)
		return output;
	try {
		const receipt = JSON.parse(output);
		if (
			typeof receipt?.threadId !== "string" ||
			!/^(?:mcp:)?[a-zA-Z0-9_-]+$/.test(receipt.threadId)
		)
			return output;
		const { probeT3 } = await import("./t3-adapter");
		const { environment } = await probeT3();
		return JSON.stringify({
			...receipt,
			sessionUrl: nativeThreads.t3.address(
				environment.environmentId,
				receipt.threadId,
			),
		});
	} catch {
		return output;
	}
}
