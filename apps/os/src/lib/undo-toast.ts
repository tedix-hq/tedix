import { toast } from "@/components/kumo/toast";

/** How long a change to a chat can be undone. */
const UNDO_MS = 5_000;

/** Says what just happened to a chat, with an Undo for five seconds. */
export function offerUndo(title: string, undo: () => void) {
	const id = toast.message(title, {
		duration: UNDO_MS,
		actions: [
			{
				children: "Undo",
				onClick: () => {
					toast.dismiss(id);
					undo();
				},
			},
		],
	});
}
