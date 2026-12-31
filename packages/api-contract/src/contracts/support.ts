import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";
import {
	FileSupportRequestSchema,
	SupportAnswerSchema,
	SupportConfigurationSchema,
	SupportReceiptSchema,
	SupportReportSchema,
} from "../schemas/support";

const ticket = z.strictObject({ ticketId: z.uuid() });
const edit = z.strictObject({
	ticketId: z.uuid(),
	expectedVersion: z.number().int().positive(),
	idempotencyKey: z.string().min(1).max(128),
});
const staffTicket = z.strictObject({
	receipt: SupportReceiptSchema,
	report: SupportReportSchema,
	mirrorWorkItemId: z.uuid(),
	draft: SupportAnswerSchema.nullable(),
	escalationWorkItemId: z.string().nullable(),
	interactionId: z.string().nullable(),
});
export const supportContract = oc.errors(baseErrors).router({
	review: oc
		.route({
			method: "POST",
			path: "/support/review",
			summary: "Record the daily internal support digest for the admin",
			mcp: { tool: "record_support_review", scope: "mcp:work.write" },
		})
		.input(z.strictObject({ summary: z.string().min(1).max(4000) }))
		.output(z.strictObject({ workItemId: z.uuid(), interactionId: z.uuid() })),
	file: oc
		.route({
			method: "POST",
			path: "/support/requests",
			summary: "File a consented support request or follow-up",
			mcp: { tool: "file_support_request", scope: "mcp:work.write" },
		})
		.input(FileSupportRequestSchema)
		.output(SupportReceiptSchema),
	status: oc
		.route({
			method: "GET",
			path: "/support/status",
			summary: "Read your public support status",
			mcp: { tool: "get_support_status", scope: "mcp:work.read" },
		})
		.input(
			ticket.extend({
				afterVersion: z.number().int().nonnegative().default(0),
			}),
		)
		.output(SupportReceiptSchema),
	mine: oc
		.route({
			method: "GET",
			path: "/support/mine",
			summary: "List your support tickets",
			mcp: { tool: "list_my_support_tickets", scope: "mcp:work.read" },
		})
		.input(
			z.strictObject({ limit: z.number().int().min(1).max(100).default(50) }),
		)
		.output(
			z.strictObject({
				items: z.array(SupportReceiptSchema),
				canReview: z.boolean(),
			}),
		),
	configure: oc
		.route({
			method: "POST",
			path: "/support/configuration",
			summary: "Configure the installation support bridge",
			mcp: {
				hidden: true,
				retired: true,
				tool: "configure_support_factory",
				audience: "platform",
			},
		})
		.input(SupportConfigurationSchema)
		.output(SupportConfigurationSchema),
	queue: oc
		.route({
			method: "GET",
			path: "/support/queue",
			summary: "Read the ticket-scoped support queue",
			mcp: { tool: "list_support_tickets", scope: "mcp:work.read" },
		})
		.input(
			z.strictObject({
				limit: z.number().int().min(1).max(100).default(50),
				includeClosed: z.boolean().default(false),
			}),
		)
		.output(z.array(staffTicket)),
	get: oc
		.route({
			method: "GET",
			path: "/support/ticket",
			summary: "Read one consented support ticket",
			mcp: { tool: "get_support_ticket", scope: "mcp:work.read" },
		})
		.input(ticket)
		.output(staffTicket),
	draft: oc
		.route({
			method: "POST",
			path: "/support/draft",
			summary:
				"Draft a cited support answer in the ticket's report.language; never sends",
			mcp: { tool: "draft_support_answer", scope: "mcp:work.write" },
		})
		.input(
			edit.extend({
				answer: SupportAnswerSchema,
			}),
		)
		.output(staffTicket),
	publish: oc
		.route({
			method: "POST",
			path: "/support/publish",
			summary: "Human admin publishes the exact reviewed support draft",
			mcp: {
				tool: "publish_support_answer",
				scope: "mcp:work.write",
			},
		})
		.input(edit)
		.output(SupportReceiptSchema),
	escalate: oc
		.route({
			method: "POST",
			path: "/support/escalate",
			summary: "Escalate diagnosis to engineering Work or one human question",
			mcp: {
				hidden: true,
				retired: true,
				tool: "escalate_support_ticket",
				scope: "mcp:work.write",
			},
		})
		.input(
			edit.extend({
				target: z.enum(["engineering", "admin"]),
				reason: z
					.string()
					.min(1)
					.max(500)
					.regex(/^[^\r\n]+$/),
			}),
		)
		.output(staffTicket),
});
