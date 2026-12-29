/** A file that is slower than this no longer holds back the rest of the page. */
const FILE_WAIT_MS = 5_000;

const arrived = Promise.withResolvers<void>();

/** Call when a file or app has downloaded, is on screen, or failed to open. */
export const reportFileArrived = () => arrived.resolve();

/**
 * Settles once the first file of this page load has arrived. Code that only
 * the panes beside the file need waits for it: on a slow connection both
 * share one line, and the person followed a link to the file.
 */
export const afterFileArrived = () =>
	Promise.race([
		arrived.promise,
		new Promise<void>((resolve) => setTimeout(resolve, FILE_WAIT_MS)),
	]);
