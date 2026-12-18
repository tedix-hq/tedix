import { TEDIX_MCP_ADDRESS } from "@/lib/desktop-panel-agents";
import type { DesktopShellApi } from "@/lib/desktop-shell";
import { CopyButton } from "./desktop-settings-panel-parts";

export function ChatGptChatSteps({ api }: { api: DesktopShellApi }) {
	return (
		<ol className="m-0 grid list-decimal gap-2 pl-5 type-tedix-body text-kumo-subtle">
			<li className="flex flex-wrap items-center gap-2">
				<span>Copy the Tedix address.</span>
				<CopyButton api={api} text={TEDIX_MCP_ADDRESS} />
			</li>
			<li className="flex flex-wrap items-center gap-2">
				<span>
					If Tedix is missing, choose + → Add custom MCP server, name it Tedix
					and paste the address.
				</span>
			</li>
			<li>
				Keep OAuth for sign-in, accept the warning, choose Create as a plugin
				and sign in to Tedix.
			</li>
		</ol>
	);
}
