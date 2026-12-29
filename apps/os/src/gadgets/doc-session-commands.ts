import {
	createLandedChanges,
	landedDelay,
	watchForInput,
	LANDED_SHOWN_MS,
	LANDED_UNDO_MS,
} from "../lib/landed-changes";
import type { DocumentContent } from "./doc-client-types";
import { blocksFromRichText, landedRanges, showLanded } from "./doc-engine";
import { savedText } from "@tedix/document-model/saved";
import type { createDocSessionContent, DocNode } from "./doc-session-content";
import type { DocSessionState } from "./doc-session";

type Action = [label: string, run: () => void];

export function createDocSessionCommands({
	session,
	content: { snapshot, check, show },
	editable,
	status,
	agentCaret,
	mark,
	noteEdit,
	shareEdit,
	scheduleOutline,
}: {
	session: DocSessionState;
	content: ReturnType<typeof createDocSessionContent>;
	editable: boolean;
	status: HTMLElement;
	agentCaret: HTMLElement;
	mark: () => void;
	noteEdit: () => void;
	shareEdit: () => void;
	scheduleOutline: () => void;
}) {
	let agentPos = -1;
	let statusTimer: ReturnType<typeof setTimeout> | undefined,
		landedTimer: typeof statusTimer,
		agentTimer: typeof statusTimer;
	// What someone else changed while the document was open here.
	const landed = createLandedChanges<DocumentContent>({
			documentBlocks: blocksFromRichText,
		}),
		input = watchForInput(window);
	let offering = false;

	/** Show a short status. Plain notes fade; anything with a choice stays. */
	function say(
		text = "",
		error = false,
		actions: Action[] = [],
		brief = false,
	) {
		clearTimeout(statusTimer);
		mark();
		offering = false;
		status.textContent = text;
		status.dataset.error = String(error);
		for (const [label, run] of actions) {
			const node = document.createElement("button");
			node.type = "button";
			node.textContent = label;
			node.onclick = run;
			status.append(node);
		}
		// A pending choice comes back once a passing note has been read.
		if (text && !actions.length)
			statusTimer = setTimeout(
				() => (landed.undoable ? offerUndo() : say()),
				brief ? 1300 : 7000,
			);
	}
	/** A save went well: what it asked or complained about is over. */
	function settled() {
		if (
			!offering &&
			(status.dataset.error === "true" || status.childElementCount)
		)
			say();
	}
	function moveAgentCaret(pos: number) {
		if (!session.editor) return;
		agentPos = pos;
		try {
			const box = session.editor.view.coordsAtPos(pos);
			agentCaret.style.left = `${box.left}px`;
			agentCaret.style.top = `${box.top}px`;
			agentCaret.style.height = `${Math.max(8, box.bottom - box.top)}px`;
			agentCaret.classList.add("on");
			clearTimeout(agentTimer);
			agentTimer = setTimeout(() => agentCaret.classList.remove("on"), 1400);
		} catch {
			agentCaret.classList.remove("on");
		}
	}

	function changed() {
		if (!session.loaded || !session.available) return;
		shareEdit();
		landed.clear();
		if (offering) say();
		noteEdit();
		scheduleOutline();
	}
	/**
	 * Show what someone else's save changed on screen: each part lights up
	 * where it is, one after another, and the first comes into view when the
	 * person is only watching. An agent's change can be taken back.
	 */
	function land(before: DocNode, after: DocNode, agent: boolean) {
		const ranges = landedRanges(before, after);
		const content = (doc: DocNode): DocumentContent => ({
			...session.draft!,
			...savedText(doc, session.draft!),
		});
		if (!before.eq(after)) landed.add(content(before), content(after), agent);
		if (!ranges.length) return;
		showLanded(session.editor!, ranges);
		if (agent) moveAgentCaret(ranges[ranges.length - 1]!.to);
		clearTimeout(landedTimer);
		landedTimer = setTimeout(
			() =>
				session.editor && !session.destroyed && showLanded(session.editor, []),
			LANDED_SHOWN_MS + landedDelay(ranges.length - 1, ranges.length),
		);
		if (input.watching && !session.dirty)
			try {
				const box = session.editor!.view.coordsAtPos(ranges[0]!.from);
				if (box.top < 56 || box.bottom > innerHeight - 24)
					scrollTo({
						top: scrollY + box.top - innerHeight / 3,
						behavior: matchMedia("(prefers-reduced-motion:reduce)").matches
							? "auto"
							: "smooth",
					});
			} catch {
				// Nothing is laid out yet, so there is nowhere to scroll to.
			}
		if (agent && editable) offerUndo();
	}
	function offerUndo() {
		say("An agent changed this document.", false, [
			["Undo agent change", undoLanded],
		]);
		offering = true;
		statusTimer = setTimeout(() => offering && say(), LANDED_UNDO_MS);
	}
	/**
	 * Take the agent's change set back out as an edit of the person's own: it
	 * saves as a new change and their own undo brings the agent's work back.
	 */
	function undoLanded() {
		if (!session.editor?.isEditable || !landed.undoable) return say();
		const before = session.editor.state.doc,
			content = landed.undo(snapshot());
		if (!content) return say();
		const next = check(content);
		show(next, true);
		if (!before.eq(session.editor.state.doc)) changed();
		showLanded(session.editor, landedRanges(before, next));
		clearTimeout(landedTimer);
		landedTimer = setTimeout(
			() =>
				session.editor && !session.destroyed && showLanded(session.editor, []),
			LANDED_SHOWN_MS,
		);
		say("Agent change undone.", false, [], true);
	}

	return {
		get offering() {
			return offering;
		},
		changed,
		say,
		settled,
		land,
		undoLanded,
		followAgentCaret() {
			if (agentPos >= 0 && agentCaret.classList.contains("on"))
				moveAgentCaret(agentPos);
		},
		stop() {
			clearTimeout(statusTimer);
			clearTimeout(landedTimer);
			clearTimeout(agentTimer);
			input.stop();
		},
	};
}
