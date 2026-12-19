import type { Components } from "@json-render/react";
import { shadcnComponents } from "@json-render/shadcn";
import { safeImageSrc, safeLinkHref } from "@tedix/widget-ui/safe-url";
import type { tedixCatalog } from "./catalog";

export const shadcnRenderers = {
	// Layout
	Stack: shadcnComponents.Stack,
	Grid: shadcnComponents.Grid,
	Card: shadcnComponents.Card,
	Tabs: shadcnComponents.Tabs,
	Accordion: shadcnComponents.Accordion,
	Separator: shadcnComponents.Separator,

	// Typography & Media
	Heading: shadcnComponents.Heading,
	Text: shadcnComponents.Text,
	// Sanitize spec URLs before passing them to the third-party components
	// that use them as DOM attributes.
	Image: (ctx) => (
		<shadcnComponents.Image
			{...ctx}
			props={{ ...ctx.props, src: safeImageSrc(ctx.props.src) ?? null }}
		/>
	),
	Avatar: (ctx) => (
		<shadcnComponents.Avatar
			{...ctx}
			props={{ ...ctx.props, src: safeImageSrc(ctx.props.src) ?? null }}
		/>
	),
	Badge: shadcnComponents.Badge,

	// Form Controls
	Button: shadcnComponents.Button,
	// An empty href would navigate the widget to itself. Render plain text
	// when the URL is rejected.
	Link: (ctx) => {
		const href = safeLinkHref(ctx.props.href);
		if (href === undefined) {
			return <span className="text-muted-foreground">{ctx.props.label}</span>;
		}
		return <shadcnComponents.Link {...ctx} props={{ ...ctx.props, href }} />;
	},
	Input: shadcnComponents.Input,
	Textarea: shadcnComponents.Textarea,
	Select: shadcnComponents.Select,
	Checkbox: shadcnComponents.Checkbox,
	Radio: shadcnComponents.Radio,
	Switch: shadcnComponents.Switch,
	Slider: shadcnComponents.Slider,
	Toggle: shadcnComponents.Toggle,
	ToggleGroup: shadcnComponents.ToggleGroup,

	// Feedback & Status
	Alert: shadcnComponents.Alert,
	Progress: shadcnComponents.Progress,
	Skeleton: shadcnComponents.Skeleton,
	Spinner: shadcnComponents.Spinner,

	Pagination: shadcnComponents.Pagination,
	Table: shadcnComponents.Table,
} satisfies Partial<Components<typeof tedixCatalog>>;
