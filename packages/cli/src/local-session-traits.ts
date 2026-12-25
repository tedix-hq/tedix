import {
	LOCAL_SESSION_ANSWER_DELIVERY,
	type LocalSessionAnswerDelivery,
} from "@tedix/api-contract/utils/local-session-delivery";

export interface LocalSessionTraits {
	/** How the supervisor may deliver to a captured local session. */
	answerDelivery: LocalSessionAnswerDelivery;
	/** The original spelling of a case-sensitive session ID is required. */
	requiresNativeSession?: boolean;
	/** What the supervisor can do with drafts after the hooks stop waiting. */
	draftDelivery: "queue" | "observe" | "skip";
}

const LOCAL_SESSION_TRAITS = {
	codex: {
		answerDelivery: LOCAL_SESSION_ANSWER_DELIVERY.codex,
		draftDelivery: "queue",
	},
	"claude-code": {
		answerDelivery: LOCAL_SESSION_ANSWER_DELIVERY["claude-code"],
		draftDelivery: "observe",
	},
	devin: {
		answerDelivery: LOCAL_SESSION_ANSWER_DELIVERY.devin,
		draftDelivery: "skip",
	},
	opencode: {
		answerDelivery: LOCAL_SESSION_ANSWER_DELIVERY.opencode,
		requiresNativeSession: true,
		draftDelivery: "observe",
	},
} satisfies Record<string, LocalSessionTraits>;

export type LocalSessionHost = keyof typeof LOCAL_SESSION_TRAITS;

export function isLocalSessionHost(host: unknown): host is LocalSessionHost {
	return typeof host === "string" && Object.hasOwn(LOCAL_SESSION_TRAITS, host);
}

export function localSessionTraits(host: LocalSessionHost): LocalSessionTraits {
	return LOCAL_SESSION_TRAITS[host];
}

interface WorkHandoffHost {
	executor: LocalSessionHost;
	exactChat: boolean;
	launchFlags(cwd: string): string[];
}

export const workHandoffHosts = {
	codex: {
		executor: "codex",
		exactChat: true,
		// A fresh process dispatches the plugin SessionStart hook.
		launchFlags: (cwd) => ["--no-daemon", "-C", cwd],
	},
	claude: { executor: "claude-code", exactChat: false, launchFlags: () => [] },
} satisfies Record<string, WorkHandoffHost>;

export function isWorkHandoffHost(
	host: unknown,
): host is keyof typeof workHandoffHosts {
	return typeof host === "string" && Object.hasOwn(workHandoffHosts, host);
}
