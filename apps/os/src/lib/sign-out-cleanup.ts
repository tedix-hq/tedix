import { toast } from "@/components/kumo/toast";
import { OS_LOGOUT_PATH } from "@/shared/session-status";
import { clearAppRuntimeCodeStore } from "./app-runtime-code-store";
import { clearCaptures } from "./capture-outbox";
import { clearChatDrafts } from "./chat-draft-storage";
import { saveOpenFiles } from "./open-frames";
import { clearWorkCompletions } from "./work-completion-storage";
import { clearWorkRunDrafts } from "./work-run-drafts";

/** App files and unsent messages on this device. */
export function forgetSignedInDeviceData() {
	void clearAppRuntimeCodeStore();
	clearChatDrafts();
	clearWorkRunDrafts();
	clearWorkCompletions();
	void clearCaptures();
}

let warned = false;

/**
 * Sign out. What is kept on this device goes with it, so an open file is
 * saved first. When that fails the person is told once; signing out again
 * then goes ahead. Without an open file a clicked link just goes on.
 */
export async function signOut(event?: { preventDefault(): void }) {
	const saving = saveOpenFiles();
	if (saving) {
		event?.preventDefault();
		if (!(await saving) && !warned) {
			warned = true;
			toast.error(
				"Your last changes in the open file are not saved yet. Wait a moment, or sign out again to leave without them.",
			);
			return;
		}
	}
	forgetSignedInDeviceData();
	if (saving || !event) window.location.assign(OS_LOGOUT_PATH);
}
