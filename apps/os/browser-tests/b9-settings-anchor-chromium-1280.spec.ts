import { runSettingsAnchor } from "./b9-settings-anchor-checks";

// Journey: on a desktop (1280px), an admin moves through Organization settings
// with the table of contents beside the page, and the current item follows hash
// changes, Back and Forward, a click and scrolling back to the top. The phone
// rail is different markup, so this desktop layout runs separately.
await runSettingsAnchor("chromium", { width: 1280, height: 900 }, "light");
