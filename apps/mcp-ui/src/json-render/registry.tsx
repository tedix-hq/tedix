import { defineRegistry } from "@json-render/react";
import { tedixCatalog } from "./catalog";
import { registryActions } from "./registry-actions";
import { commerceRenderers } from "./registry-commerce-components";
import { dashboardRenderers } from "./registry-dashboard-components";
import { decisionRenderers } from "./registry-decision-components";
import { searchRenderers } from "./registry-search-components";
import { shadcnRenderers } from "./registry-shadcn-components";

export const { registry: tedixRegistry, handlers: tedixHandlers } =
	defineRegistry(tedixCatalog, {
		components: {
			...shadcnRenderers,
			...dashboardRenderers,
			...commerceRenderers,
			...decisionRenderers,
			...searchRenderers,
		},
		actions: registryActions,
	});
