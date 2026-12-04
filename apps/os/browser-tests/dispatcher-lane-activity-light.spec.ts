import { runLaneActivity } from "./dispatcher-lane-health-checks";

// Journey: an operator opens Runners on a phone (375px) and on the narrowest
// two-column desktop (1048px), and busy, idle and stopped runner rows with a
// very long task title fit without sideways scrolling. The table drops columns
// below 640px, so the two widths are different layouts.
await runLaneActivity("light");
