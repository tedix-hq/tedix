---
"@tedix/cli": patch
---

Runners can offer Clef every route that can run now instead of only the first matching routing rule's routes. Set `routeOffer: "all"` in the routing policy to switch. The default, `shadow`, keeps picking from the rule's routes and records Clef's pick from all routes on each Runner choice for comparison.
