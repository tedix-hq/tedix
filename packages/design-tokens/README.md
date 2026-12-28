# @tedix/design-tokens

Shared design token vocabulary, typed widget values, and Kumo/widget CSS bridges.

## Overview

`packages/design-tokens` is the single source of truth for spacing, radius,
typography, weight, and duration values used across Tedix's product surfaces.
Typed widget values and the CSS bridges are maintained alongside each other;
tests check widget parity, the stacking ladder, and styling invariants.
The package has no runtime dependencies and works in Node, Bun, and
Cloudflare Workers builds.

Consumers:

- `apps/cms` — theme preference code and shared styles copied into the CMS
  templates.
- `apps/cms-runtime` — public site CSS and theme initialization.
- `apps/desktop` — public CSS for desktop screens.
- `apps/os` — Kumo and feed-deck CSS, brand colors, and widget tokens.
- `apps/session-broker` — shared page styles for sign-in.
- `apps/widget` — typed widget values.
- `packages/auth` — shared page styles for product session brokerage.
- `packages/cli` — shared page styles for the local sign-in callback.
- `packages/widget-ui` — widget values, widget CSS, and color utilities.

## Exports

```typescript
import {
	widgetTokens,
	widgetHostCssVariables,
} from "@tedix/design-tokens/widget";
import "@tedix/design-tokens/kumo.css";
import "@tedix/design-tokens/widget.css";
```

The package also exports `feed-deck.css`, `public.css`, `public-page`,
`theme-preference`, `brand-colors`, `brand-color-contrast`, `color-contrast`,
`organization-color-palette` and `oklch`.

## Usage

### Widget baseline (`./widget`, `./widget.css`)

`widgetTokens`/`widgetHostCssVariables` provide typed radius, control-height,
and icon-size scales for the embeddable widget; `widget.css` ships the same
values as a `:root` CSS custom-property block for direct stylesheet import.

### Kumo application bridge (`./kumo.css`)

`kumo.css` projects each app's Tedix palette into Kumo semantic roles and owns
the shared product font stacks plus explicit caption, label, control, body, and
dialog sizes. `apps/os` imports it after Kumo's Tailwind theme from its app-local
stylesheet; only the palette variables themselves remain app-owned.

### Activity and Decisions (`./feed-deck.css`)

The `.feed-deck` scope maps the resolved OS palette, including organization
appearance, to the Activity and Decisions apps and owns their proposal type
scale, spacing and motion tokens. It does not change the shell palette.

## Related

- Runtime adapters map their platform-specific primitives back to the tokens
  exported here.
