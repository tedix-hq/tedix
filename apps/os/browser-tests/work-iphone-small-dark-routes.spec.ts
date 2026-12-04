import { runWorkIphone } from "./work-iphone-checks";

// Journey: on the smallest iPhone (375x667, dark), someone opens every Work
// route, and each page fits the screen with no sideways scroll, clipped text or
// zooming fields, even when a project's owner name is very long.
await runWorkIphone("375x667", "dark", "routes");
