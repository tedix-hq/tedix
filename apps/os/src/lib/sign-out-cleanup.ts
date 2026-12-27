import { clearAppRuntimeCodeStore } from "./app-runtime-code-store";
import { clearChatDrafts } from "./chat-draft-storage";
import { clearWorkRunDrafts } from "./work-run-drafts";

/** Signing out: app files and unsent messages on this device go with it. */
export function forgetSignedInDeviceData() {
	void clearAppRuntimeCodeStore();
	clearChatDrafts();
	clearWorkRunDrafts();
}
