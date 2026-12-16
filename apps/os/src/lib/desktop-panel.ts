/**
 * The desktop settings pages' view logic, ported from
 * `apps/desktop/src/{ui-parts,settings,this-mac-view,tool-connection}.ts`.
 * The DOM helpers became plain descriptors: a `PanelCommand` names one IPC
 * call the settings components run through `window.tedixShell`.
 */
import type {
	PanelAction,
	PanelLink,
	RunnerField,
	SetupAction,
} from "./desktop-shell";

export const EXECUTOR_NAMES: Record<string, string> = {
	codex: "Codex",
	"claude-code": "Claude Code",
	cursor: "Cursor",
	antigravity: "Antigravity",
	devin: "Devin",
	opencode: "OpenCode",
	t3: "T3",
	"any-local": "Any agent",
};

/** The Mac app each coding tool comes with, for its icon and app links. */
export const TOOL_APPS: Record<
	string,
	"chatgpt" | "claude" | "t3" | "cursor" | "antigravity" | "devin" | "opencode"
> = {
	codex: "chatgpt",
	claude: "claude",
	t3: "t3",
	cursor: "cursor",
	antigravity: "antigravity",
	devin: "devin",
	opencode: "opencode",
};

export type PanelCommand =
	| { type: "setup"; action: SetupAction; id?: string }
	| { type: "panel"; name: PanelAction }
	| {
			type: "set";
			index: number;
			key: RunnerField;
			value: string | boolean | undefined;
	  }
	| { type: "open"; link: PanelLink }
	| { type: "openOs"; path: string }
	| { type: "pickAccount"; host: "codex" | "claude" }
	| { type: "copy"; text: string }
	| { type: "openWork"; itemId: string };

export interface PanelActionDesc {
	label: string;
	kind: "primary" | "plain" | "quiet" | "link";
	command?: PanelCommand;
	/** Shown with a spinner until the call settles. */
	pending?: string;
	/** Shown for a moment after the call succeeds. */
	done?: string;
	/** Tells apart buttons with the same words. */
	key?: string;
	disabled?: boolean;
	/** The row's own refresh covers this; it renders as an icon button. */
	recheck?: boolean;
}

export const orgName = (id: string) => id.replace(/^org_/, "");
export const person = ({ name, email }: { name: string; email: string }) =>
	name || email || "your account";

export const checkAgainDesc = (label = "Check again"): PanelActionDesc => ({
	label,
	kind: "quiet",
	recheck: true,
	command: { type: "setup", action: "check" },
	pending: "Checking…",
	key: "check",
});

const DAY = 24 * 60 * 60_000;
export function ago(iso: string): string {
	const at = Date.parse(iso);
	if (!Number.isFinite(at)) return "";
	const days = Math.floor((Date.now() - at) / DAY);
	if (days < 1) return "Today";
	if (days === 1) return "Yesterday";
	if (days < 30) return `${days} days ago`;
	const months = Math.round(days / 30);
	return months < 12
		? `${months} month${months === 1 ? "" : "s"} ago`
		: `${Math.round(months / 12)} year${months < 18 ? "" : "s"} ago`;
}
