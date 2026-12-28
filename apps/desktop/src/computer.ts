/**
 * What the app's text calls the person's computer: "this Mac" on macOS,
 * "this computer" elsewhere. Pages read it from the browser's own name,
 * because they have no `process`.
 */
const mac =
	typeof process === "object" && typeof process.platform === "string"
		? process.platform === "darwin"
		: navigator.userAgent.includes("Macintosh");
export const computer = mac ? "Mac" : "computer";
/** The same in a menu title: "Pause Work on This Computer". */
export const Computer = mac ? "Mac" : "Computer";
