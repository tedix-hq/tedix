import { runLaneStates } from "./dispatcher-lane-health-checks";

// Journey: on a phone, an operator opens Runners, sees the problems region with
// its clearing links, opens a runner's skipped tasks and expands historical
// runners without the page scrolling sideways; with no reports or a failed
// read, the page says so instead of showing rows. Task activity rows run as
// dispatcher-lane-activity-light.spec.ts.
await runLaneStates();
