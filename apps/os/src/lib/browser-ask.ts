/**
 * Brings what the person took from a browser tab into the message they are
 * writing. The cloud browser calls `askInChat`; Tedix Desktop, whose tabs are
 * windows of its own, sends an event to this page instead.
 */
import type { AskAnswer, AskFile } from "@tedix/api-contract/utils/browser-ask";

export type AskTarget = {
	/** Adds files that stay on this device until the message is sent. */
	onAsk: (files: File[]) => void;
	/** How many more files the message can carry. */
	room: () => number;
};
type ChatBox = { element: HTMLElement; target: () => AskTarget | null };

const EVENT = "tedix-browser-ask";
const boxes = new Set<ChatBox>();

function toFile(file: AskFile) {
	const body =
		file.type === "image/jpeg"
			? Uint8Array.from(atob(file.base64), (char) => char.charCodeAt(0))
			: file.text;
	return new File([body], file.name, { type: file.type });
}

/** Nothing is sent: the person still writes the question and presses Send. */
export function askInChat(files: AskFile[]): AskAnswer {
	const open = [...boxes].filter(
		({ element, target }) => target() && element.checkVisibility(),
	);
	// A side chat sits in the panel; the chat beside the tab comes first.
	const box = open.find(({ element }) => !element.closest("aside")) ?? open[0];
	const target = box?.target();
	if (!box || !target) return "none";
	if (target.room() < files.length) return "full";
	target.onAsk(files.map(toFile));
	box.element
		.querySelector<HTMLElement>('[data-slot="chat-message-box"] textarea')
		?.focus({ preventScroll: true });
	return "added";
}

function receive(event: Event) {
	const { detail } = event as CustomEvent<string>;
	// Desktop reads the answer as soon as the event returns.
	document.documentElement.setAttribute(
		"data-tedix-browser-ask",
		askInChat(JSON.parse(detail) as AskFile[]),
	);
}

export function registerAskBox(box: ChatBox) {
	if (!boxes.size) document.addEventListener(EVENT, receive);
	boxes.add(box);
	return () => {
		boxes.delete(box);
		if (!boxes.size) document.removeEventListener(EVENT, receive);
	};
}
