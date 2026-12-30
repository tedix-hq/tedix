import { useEffect, useLayoutEffect, useRef } from "react";
import { Textarea } from "@/components/kumo/textarea";
import type { SetDraft } from "./composer-input-controls";

/** What the desktop app's quick chat bar hands over; the page sets `outcome`. */
interface NewChatMessage {
	text: string;
	/** Puts the text in an empty message box without sending it. */
	draftOnly: boolean;
	outcome?: string | Promise<string>;
}

async function send(form: HTMLFormElement | null | undefined): Promise<string> {
	for (let waited = 0; waited < 25; waited++) {
		await new Promise((resolve) => setTimeout(resolve, 200));
		const button = form?.querySelector<HTMLButtonElement>(
			'button[type="submit"]',
		);
		if (!button || button.disabled) continue;
		button.click();
		return "sent";
	}
	return "filled";
}

export const inDesktopApp = () => navigator.userAgent.includes("TedixDesktop/");

/**
 * Takes the message typed in the desktop app's quick chat bar. The app sends
 * a `tedix:new-chat` event until a message box accepts it. Apps up to 0.1.147
 * look for a text field labelled "Message…" and fill that in instead: the
 * hidden field is theirs, whatever editor the person sees.
 */
export function DesktopNewChat({
	draft,
	setDraft,
	blocked,
}: {
	draft: string;
	setDraft: SetDraft;
	/** The box cannot take text now; the app tries again. */
	blocked: boolean;
}) {
	const field = useRef<HTMLTextAreaElement>(null);
	const latest = useRef({ draft, setDraft, blocked });
	useLayoutEffect(() => {
		latest.current = { draft, setDraft, blocked };
	});
	useEffect(() => {
		const take = (event: Event) => {
			const box = latest.current;
			if (event.defaultPrevented || box.blocked) return;
			event.preventDefault();
			const { detail } = event as CustomEvent<NewChatMessage>;
			if (detail.draftOnly && box.draft.trim()) {
				detail.outcome = "no message field";
				return;
			}
			box.setDraft(detail.text);
			detail.outcome = detail.draftOnly ? "filled" : send(field.current?.form);
		};
		window.addEventListener("tedix:new-chat", take);
		return () => window.removeEventListener("tedix:new-chat", take);
	}, []);
	return (
		<Textarea
			ref={field}
			hidden
			aria-label="Message from the quick chat bar"
			readOnly={blocked}
			value={draft}
			onChange={(event) => setDraft(event.currentTarget.value)}
		/>
	);
}
