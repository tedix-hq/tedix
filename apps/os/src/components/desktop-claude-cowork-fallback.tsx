import { Button } from "@/components/kumo/button";
import type { DesktopShellApi } from "@/lib/desktop-shell";

export function ClaudeCoworkFallback({ api }: { api: DesktopShellApi }) {
	return (
		<p className="m-0">
			Can’t add a connector?{" "}
			<Button
				onClick={() => void api.action("save-claude-plugin")}
				className="h-auto p-0 type-tedix-label"
				variant="link"
			>
				Save the plugin file
			</Button>{" "}
			and choose Add → Upload plugin in Claude.
		</p>
	);
}
