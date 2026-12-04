import { runSettingsAnchor } from "./b9-settings-anchor-checks";

// Journey: on an iPhone-sized Safari (WebKit, 375px), an admin opens account
// settings and a tedi's settings while its code is still loading and keeps one
// page throughout, opens the settings sheet to reach My accounts and Activity
// log with Back and Forward restoring the active row, then moves through
// Organization sections with the scrolling phone rail by hash, history and
// Option+Tab, each section link a 44px target. WebKit stays because only its
// keyboard mode needs Option+Tab to reach links.
await runSettingsAnchor("webkit", { width: 375, height: 667 }, "dark");
