import { spawn } from "node:child_process";
import { desktopChannel } from "./channel";
import { readRunners, servingRunner } from "./runners-file";
import { findTedix, personEnv, toolPath } from "./shell";

type Share = { organization: string; chat: string; tedi: string; id: string };

// The CLI gets only the shares for this chat, never the URLs or the user's
// cookies. Closing the pipe withdraws the browser when the last share ends.
export function sharedBrowserConnection(
	log: (message: string) => void,
	failed: (chat: string) => void,
) {
	let previous = "";
	let current: ReturnType<typeof spawn> | undefined;
	let key = "";
	return {
		sync(shares: Share[]) {
			const ids = shares.map((s) => s.id).join(",");
			if (ids === previous) return;
			previous = ids;
			const first = shares[0];
			if (!first || first.chat !== key) {
				current?.stdin?.end();
				current = undefined;
				key = "";
			}
			if (!first) return;
			if (!current) {
				const serving = servingRunner(readRunners());
				if (
					!serving?.workspace ||
					serving.organization === first.organization ||
					serving.machineWriteMode !== "allow"
				)
					return;
				const cli = findTedix();
				if (!cli) return failed(first.chat);
				const child = spawn(
					cli,
					[
						"lane",
						"serve",
						"--workspace",
						serving.workspace,
						"--organization",
						first.organization,
						"--shared-browser-only",
					],
					{
						env: { ...personEnv(), PATH: toolPath() },
						stdio: ["pipe", "ignore", "ignore"],
					},
				);
				current = child;
				key = first.chat;
				child.stdin.on("error", () => child.kill());
				child.on("error", () =>
					log("Could not start shared browser connection"),
				);
				child.on("close", () => {
					if (current === child) {
						current = undefined;
						log("Shared browser connection ended before the tab was closed");
						failed(first.chat);
					}
				});
			}
			current.stdin?.write(
				JSON.stringify({
					channel: desktopChannel,
					chat: first.chat,
					tedi: first.tedi,
					tabs: shares
						.filter(
							(s) =>
								s.chat === key &&
								s.organization === first.organization &&
								s.tedi === first.tedi,
						)
						.map((s) => s.id),
				}) + "\n",
			);
		},
	};
}
