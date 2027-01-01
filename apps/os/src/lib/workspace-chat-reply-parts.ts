import type { ChatStep, ChatTurn } from "./workspace-chat-state";

/**
 * A reply that wrote, used a tool and wrote again, in the order it happened:
 * each section is some text and the steps that followed it, and `final` is
 * what came after the last step. Null when no text came before a step.
 */
export function replyParts(turn: ChatTurn): {
	sections: Array<{ text: string; steps: ChatStep[] }>;
	final: string;
} | null {
	const written = (turn.written ?? [])
		.filter(
			({ seq }) =>
				seq <= (turn.replyThroughSeq ?? Infinity) &&
				!turn.replyRestarts?.some((cut) => seq > cut.afterSeq && seq < cut.seq),
		)
		.sort((a, b) => a.seq - b.seq);
	const steps = [...turn.steps].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
	const sections: Array<{ text: string; steps: ChatStep[] }> = [];
	let next = 0;
	for (const step of steps) {
		let text = "";
		while (next < written.length && written[next]!.seq < (step.seq ?? 0))
			text += written[next++]!.text;
		const open = sections.at(-1);
		if (open && !text.trim()) open.steps.push(step);
		else sections.push({ text, steps: [step] });
	}
	// `assistant.done` names the final text; a stopped reply has only its pieces.
	const final =
		turn.replyDoneSeq === undefined
			? written
					.slice(next)
					.map(({ text }) => text)
					.join("")
			: turn.reply;
	for (const section of sections)
		if (section.text.trim() === final.trim()) section.text = "";
	return sections.some(({ text }) => text.trim()) ? { sections, final } : null;
}
