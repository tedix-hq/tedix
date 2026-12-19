export const JUDGE_PROMPT = `Each numbered candidate below is work one person did in coding-agent sessions, with the titles of the sessions it came from. Under it are existing Work Items (W1..) on their team's board; the team's projects (P1..) are listed first.
For each candidate decide:
- "same": the W that already is this deliverable or outcome, even if worded differently or scoped a little differently (a completed item counts: the work is done). It must cover the requested platform, client and output: a generic getting-started guide does not establish that a Windows install guide exists. An item for a whole area, period or program that only includes this work is not the same; neither is an item for one part of a larger candidate. Empty if none is.
- "parent": when not "same", an OPEN W that is a broader effort this belongs under, else empty.
- "project": the P this work most likely belongs to: its product, client, program or kind of work (outreach to leads belongs with go-to-market work). A word in common is not enough (a "catalog" screen in someone's own app is not an MCP catalog). Empty when no project is about this kind of work.
When unsure about "same" or "parent", leave it empty.
Return ONLY a JSON array: [{"c":<number>,"same":"W<n> or empty","parent":"W<n> or empty","project":"P<n> or empty"}].

`;

export const CONFIRM_PROMPT = `Below is a piece of work one person did, then the existing Work Items on their team's board closest to it. Does one of those items already cover this work?
- It covers it when it is the same problem, fix or deliverable, even if worded differently, or when this work is just a step toward the item's own deliverable (writing the slides for "Prepare and give the keynote at the summit").
- It is BROADER when it spans several separate deliverables, periods, clients or a whole program, and this work is one distinct piece of it that is worth tracking on its own (matching the August card payments within "Close the books for January to September").
- An item for only one part of this work does not cover it.
Reply with exactly one token and nothing else: the number of the item that covers it, B and the number of a broader item (for example B2), or 0.

`;
