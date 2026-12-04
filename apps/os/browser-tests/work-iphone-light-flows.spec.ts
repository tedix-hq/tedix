import { runWorkIphone } from "./work-iphone-checks";

// Journey: on an iPhone 13 (390x844, light), someone opens a new epic form, the
// Feed's Today links, Projects, a project's contributors, Approvals history,
// Requests, a Work item and a request; every control is a 44px target on top,
// Requests read as a list without raw ids, and comment and answer fields stay
// 16px and above the keyboard.
await runWorkIphone("390x844", "light", "flows");
