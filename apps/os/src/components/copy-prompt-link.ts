import { toast } from "@/components/kumo/toast";
import { promptLink } from "@/lib/chat-links";
import { copyText } from "@/hooks/use-copy-text";

/** Copies a link that opens a new chat with this message filled in. */
export function copyPromptLink(text: string) {
	void copyText(promptLink(text)).then((ok) =>
		ok
			? toast.success("Prompt link copied")
			: toast.error("Could not copy the link"),
	);
}
