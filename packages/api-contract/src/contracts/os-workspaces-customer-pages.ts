import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import {
	CustomerMatchInputSchema,
	CustomerMatchResultSchema,
	CustomerPageInputSchema,
	CustomerPageSchema,
} from "../schemas/customer-page";

export const customerPagesContract = oc.router({
	get: oc
		.route({
			method: "POST",
			path: "/customer-page",
			summary: "Read everything about one customer on one page",
			description:
				"Prepare for a call: the customer's contact row, files, tasks and messages that are linked or name the customer, and open questions, each with source and date. Only records the caller may already open are returned. Records with match possible only share the name; say so when you use them.",
			mcp: {
				tool: "read_customer_page",
				kind: "read",
				endpointScope: "mcp:apps.read",
			},
		})
		.input(CustomerPageInputSchema)
		.output(CustomerPageSchema),
	decide: oc
		.route({
			method: "POST",
			path: "/customer-page/matches",
			summary: "Confirm or remove a possible customer match",
			description:
				"Record once, for everyone who uses this workspace, whether a name match on the customer page is about this customer. Ask the person first unless they told you which matches are right.",
			mcp: {
				tool: "decide_customer_match",
				kind: "write",
				endpointScope: "mcp:apps.write",
			},
		})
		.input(CustomerMatchInputSchema)
		.output(CustomerMatchResultSchema),
});
