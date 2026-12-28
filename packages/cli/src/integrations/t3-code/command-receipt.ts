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

/** In text wait mode the CLI writes the exact launched thread to stderr
 * before it waits. Never infer a session from the title or answer text. */
export function watchThreadLaunch(
	command: string,
	publish: (text: string) => void,
) {
	if (
		!/^t3\s+thread\s+start\s/.test(command) ||
		!/(?:^|\s)--wait(?:\s|$)/.test(command) ||
		command.includes("--base-dir") ||
		/\s--json(?:\s|$)/.test(command)
	)
		return;
	let prefix = "";
	let ended = false;
	let session:
		| Promise<{ threadId: string; sessionUrl: string } | undefined>
		| undefined;
	return {
		stderr(chunk: string) {
			if (ended || session || prefix.length >= 256) return;
			prefix += chunk.slice(0, 256);
			if (!prefix.includes("\n")) return;
			const id = /^Thread ((?:mcp:)?[\w-]+)\r?\n/.exec(prefix)?.[1];
			if (!id) {
				ended = true;
				return;
			}
			session = import("./t3-adapter")
				.then(async ({ probeT3 }) => {
					const { environment } = await probeT3();
					const receipt = {
						threadId: id,
						sessionUrl: nativeThreads.t3.address(environment.environmentId, id),
					};
					if (!ended)
						publish(JSON.stringify({ sessionUrl: receipt.sessionUrl }));
					return receipt;
				})
				.catch(() => undefined);
		},
		async finish(output: string, code: number | null) {
			ended = true;
			const receipt = await session;
			if (!receipt) return output;
			const reply = output.replace(/^Thread (?:mcp:)?[\w-]+\r?\n/, "");
			return JSON.stringify({
				...receipt,
				status: code === 0 ? "completed" : "ended",
				reply,
			});
		},
	};
}
