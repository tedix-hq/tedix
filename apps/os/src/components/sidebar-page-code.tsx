import { preloadable } from "@/lib/preloadable";

export const UsageApp = preloadable(() =>
	import("./compute-page").then((m) => m.ComputePage),
);
export const ComputersApp = preloadable(() =>
	import("./computers-app").then((m) => m.ComputersApp),
);
