import { OsRouterLink } from "@/components/kumo/link-provider";
import { PageBack } from "@/components/kumo/page";
import { openedFromQueue, workQueueReturn } from "@/lib/work-queue-return";

/**
 * Back to the Work list the person came from, with its tab and filters. Opened
 * straight from that list, it steps back in history so the list keeps its
 * scroll position; opened from a shared link, it goes to Needs you.
 */
export function WorkQueueBack() {
	const queue = workQueueReturn();
	return (
		<PageBack
			render={
				<OsRouterLink
					href={queue.href}
					onClick={(event) => {
						if (
							event.button !== 0 ||
							event.metaKey ||
							event.ctrlKey ||
							event.shiftKey ||
							event.altKey ||
							!openedFromQueue(queue.index)
						)
							return;
						event.preventDefault();
						window.history.back();
					}}
				/>
			}
		>
			{queue.label}
		</PageBack>
	);
}
