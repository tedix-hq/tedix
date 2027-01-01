import { renderOsDocumentMarkdown } from "@tedix/api-contract/utils/os-output-markdown";
import { Button } from "@/components/kumo/button";
import { handoffDraft, keepHandoffDraft } from "@/lib/chat-handoff";
import { shareLinkPath } from "@/lib/share-link-session";
import { germanCopy } from "@/shared/os-copy-de";

/** A colleague takes a shared document into a new chat of their own. */
export function ContinueInChat({
	id,
	title,
	content,
}: {
	id: string;
	title: string;
	content: Parameters<typeof renderOsDocumentMarkdown>[0];
}) {
	return (
		<Button
			size="sm"
			onClick={() => {
				keepHandoffDraft(
					id,
					handoffDraft(
						title,
						renderOsDocumentMarkdown(content),
						shareLinkPath(id),
					),
				);
				const url = new URL("/chat", window.location.origin);
				url.searchParams.set("handoff", id);
				window.location.assign(url);
			}}
		>
			{germanCopy("Continue in my chat", "In meinem Chat weitermachen")}
		</Button>
	);
}
