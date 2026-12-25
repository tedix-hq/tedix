import { DESKTOP_LINK_TOOL } from "@tedix/api-contract/utils/desktop-shell";

const ACTIONS = [
	"check",
	"manage-cli",
	"restore-cli",
	"sign-in",
	"add-organization",
	"select-organization",
	"app-sign-in",
	"cancel",
	DESKTOP_LINK_TOOL,
	"verify",
	"run-tasks",
	"choose-folder",
	"clear-folder",
	"remove",
	"replace-plugin",
	"sessions-on",
	"sessions-off",
	"account-sign-in",
	"open-sign-in",
	"link-mac",
	"follow-runs",
] as const;

export type SetupAction = (typeof ACTIONS)[number];

export function isSetupAction(action: string): action is SetupAction {
	return ACTIONS.some((known) => known === action);
}

/** What the checklist needs from the desktop window. */
export interface SetupHost {
	chooseFolder: () => Promise<string | undefined>;
	appSignIn: () => Promise<void>;
	/** Links this Mac to the signed-in organization; returns the name it got. */
	linkMac: () => Promise<string>;
	openSignIn: (url: string) => Promise<void>;
	/** Opens a Tedix OS page in the browser, where provider sign-ins finish. */
	openOsInBrowser: (path: string) => Promise<void>;
	/** Starts this Mac's runners when none run; leaves running ones alone. */
	startRunnersIfStopped: () => Promise<void>;
	/** Asks the person before Tedix is taken out of an agent. */
	confirmRemove: (name: string) => Promise<boolean>;
	/** Which agents run tasks changed outside the task switches. */
	tasksChanged: () => void;
}
