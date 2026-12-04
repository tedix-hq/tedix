import { runWorkIphone } from "./work-iphone-checks";

// Journey: on the smallest iPhone (375x667, dark), someone uses the view
// controls on Agents, Office, Outbound, Cases and Capacity, and every link,
// button and field is a 44px target inside the screen that nothing covers.
await runWorkIphone("375x667", "dark", "controls");
