import { runWorkHeadings } from "./work-iphone-checks";

// Journey: someone opens Work Feed and Deck in dark mode on a phone (390px) and
// on a desktop (1280px), and each page shows one visible "Activity" or
// "Decisions" heading before its content; the desktop Capacity page fits
// without clipped or sideways-scrolling text. Phone and desktop render
// different page shells, so both widths stay.
await runWorkHeadings("dark");
