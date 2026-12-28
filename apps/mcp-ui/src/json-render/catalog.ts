/**
 * Tedix Component Catalog for json-render
 *
 * Uses @json-render/shadcn for standard UI components and defines
 * custom Tedix-specific components on top.
 *
 * @module @tedix/mcp-ui/json-render/catalog
 */

import { defineCatalog } from "@json-render/core";
import { schema } from "@json-render/react/schema";
import { shadcnComponentDefinitions } from "@json-render/shadcn/catalog";
import { catalogActions } from "./catalog-actions";
import { commerceComponents } from "./catalog-commerce-components";
import { dashboardComponents } from "./catalog-dashboard-components";
import { decisionComponents } from "./catalog-decision-components";
import { searchComponents } from "./catalog-search-components";

export const tedixCatalog = defineCatalog(schema, {
	components: {
		// =====================================================================
		// from @json-render/shadcn (standard UI components)
		// =====================================================================

		// Layout
		Stack: shadcnComponentDefinitions.Stack,
		Grid: shadcnComponentDefinitions.Grid,
		Card: shadcnComponentDefinitions.Card,
		Tabs: shadcnComponentDefinitions.Tabs,
		Accordion: shadcnComponentDefinitions.Accordion,
		Separator: shadcnComponentDefinitions.Separator,

		// Typography & Media
		Heading: shadcnComponentDefinitions.Heading,
		Text: shadcnComponentDefinitions.Text,
		Image: shadcnComponentDefinitions.Image,
		Avatar: shadcnComponentDefinitions.Avatar,
		Badge: shadcnComponentDefinitions.Badge,

		// Form Controls
		Button: shadcnComponentDefinitions.Button,
		Link: shadcnComponentDefinitions.Link,
		Input: shadcnComponentDefinitions.Input,
		Textarea: shadcnComponentDefinitions.Textarea,
		Select: shadcnComponentDefinitions.Select,
		Checkbox: shadcnComponentDefinitions.Checkbox,
		Radio: shadcnComponentDefinitions.Radio,
		Switch: shadcnComponentDefinitions.Switch,
		Slider: shadcnComponentDefinitions.Slider,
		Toggle: shadcnComponentDefinitions.Toggle,
		ToggleGroup: shadcnComponentDefinitions.ToggleGroup,

		// Feedback & Status
		Alert: shadcnComponentDefinitions.Alert,
		Progress: shadcnComponentDefinitions.Progress,
		Skeleton: shadcnComponentDefinitions.Skeleton,
		Spinner: shadcnComponentDefinitions.Spinner,

		// Navigation
		Pagination: shadcnComponentDefinitions.Pagination,

		// Data
		Table: shadcnComponentDefinitions.Table,
		...dashboardComponents,
		...commerceComponents,
		...decisionComponents,
		...searchComponents,
	},

	actions: catalogActions,
});

/**
 * Compact shape for Code Mode discovery. The response lists allowed actions
 * separately, and validate_layout checks them. Avoid repeating the full
 * action schema for every event in the model's catalog response.
 */
export function getTediJsonSchema(): Record<string, unknown> {
	const jsonSchema = tedixCatalog.jsonSchema() as {
		properties: {
			elements: {
				additionalProperties: { properties: Record<string, unknown> };
			};
		};
	};
	jsonSchema.properties.elements.additionalProperties.properties.on = {
		type: "object",
	};
	return jsonSchema;
}
