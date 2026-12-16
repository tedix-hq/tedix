import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import { z } from "zod";
import { baseErrors } from "../errors";
import {
	CalendarAccountSelectionSchema,
	CalendarConfigurationSchema,
	CalendarConfigRevisionSchema,
	CalendarInfoSchema,
	CalendarPlanSchema,
	CalendarReceiptSchema,
	CalendarStatusSchema,
	ConfigureCalendarsInputSchema,
} from "../schemas/calendar-coordinator";
export const calendarCoordinatorContract = oc
	.route({ tags: ["calendar-coordinator"], prefix: "/calendar-coordinator" })
	.errors(baseErrors)
	.router({
		supportedAccounts: oc
			.route({
				method: "GET",
				path: "/accounts",
				mcp: {
					tool: "list_calendar_accounts",
					kind: "read",
					scope: "mcp:apps.read",
				},
			})
			.input(z.object({ scope: z.enum(["tenant", "user"]) }).strict())
			.output(
				z.array(
					CalendarAccountSelectionSchema.extend({
						instanceLabel: z.string(),
						accountSubject: z.string().nullable(),
					}),
				),
			),
		listCalendars: oc
			.route({
				method: "GET",
				path: "/calendars",
				mcp: {
					tool: "list_account_calendars",
					kind: "read",
					scope: "mcp:apps.read",
				},
			})
			.input(CalendarAccountSelectionSchema)
			.output(
				z.object({
					account: CalendarAccountSelectionSchema.extend({
						instanceLabel: z.string(),
						accountSubject: z.string().nullable(),
					}),
					calendars: z.array(CalendarInfoSchema),
				}),
			),
		list: oc
			.route({
				method: "GET",
				path: "/configurations",
				mcp: {
					tool: "list_calendar_coordinators",
					kind: "read",
					scope: "mcp:apps.read",
				},
			})
			.input(z.object({ workspaceId: z.string().uuid() }).strict())
			.output(z.array(CalendarConfigurationSchema)),
		configure: oc
			.route({
				method: "POST",
				path: "/configurations",
				mcp: {
					tool: "configure_calendar_coordinator",
					kind: "write",
					scope: "mcp:apps.write",
				},
			})
			.input(ConfigureCalendarsInputSchema)
			.output(CalendarConfigurationSchema),
		activate: oc
			.route({
				method: "POST",
				path: "/{id}/activate",
				mcp: {
					tool: "activate_calendar_coordinator",
					kind: "destructive",
					scope: "mcp:apps.admin",
				},
			})
			.input(
				CalendarConfigRevisionSchema.extend({
					actions: z.array(z.enum(["create", "update", "delete"])).min(1),
				}),
			)
			.output(CalendarConfigurationSchema),
		deactivate: oc
			.route({
				method: "POST",
				path: "/{id}/deactivate",
				mcp: {
					tool: "deactivate_calendar_coordinator",
					kind: "destructive",
					scope: "mcp:apps.admin",
				},
			})
			.input(CalendarConfigRevisionSchema)
			.output(CalendarConfigurationSchema),
		preview: oc
			.route({
				method: "POST",
				path: "/{id}/preview",
				mcp: {
					tool: "preview_calendar_reconciliation",
					kind: "write",
					scope: "mcp:apps.write",
				},
			})
			.input(CalendarConfigRevisionSchema)
			.output(CalendarPlanSchema),
		apply: oc
			.route({
				method: "POST",
				path: "/{id}/apply",
				mcp: {
					tool: "apply_calendar_reconciliation",
					kind: "destructive",
					scope: "mcp:apps.admin",
				},
			})
			.input(CalendarConfigRevisionSchema.extend({ planId: z.string().uuid() }))
			.output(CalendarReceiptSchema),
		previewCompensation: oc
			.route({
				method: "POST",
				path: "/{id}/compensation-preview",
				mcp: {
					tool: "preview_calendar_compensation",
					kind: "write",
					scope: "mcp:apps.write",
				},
			})
			.input(
				CalendarConfigRevisionSchema.extend({
					planId: z.string().uuid(),
					actionIds: z.array(z.string()).min(1).max(20),
				}),
			)
			.output(CalendarPlanSchema),
		compensate: oc
			.route({
				method: "POST",
				path: "/{id}/compensate",
				mcp: {
					tool: "compensate_calendar_reconciliation",
					kind: "destructive",
					scope: "mcp:apps.admin",
				},
			})
			.input(CalendarConfigRevisionSchema.extend({ planId: z.string().uuid() }))
			.output(CalendarReceiptSchema),
		recover: oc
			.route({
				method: "POST",
				path: "/{id}/recover",
				mcp: {
					tool: "recover_calendar_reconciliation",
					kind: "write",
					scope: "mcp:apps.write",
				},
			})
			.input(CalendarConfigRevisionSchema.extend({ planId: z.string().uuid() }))
			.output(CalendarReceiptSchema),
		reconcileSubscription: oc
			.route({
				method: "POST",
				path: "/subscriptions/{subscriptionId}/reconcile",
				mcp: {
					tool: "reconcile_calendar_subscription",
					kind: "destructive",
					scope: "mcp:apps.admin",
				},
			})
			.input(
				z.object({
					subscriptionId: z.string().uuid(),
					expectedSkillRevision: z.number().int().positive(),
				}),
			)
			.output(CalendarReceiptSchema),
		status: oc
			.route({
				method: "GET",
				path: "/{id}",
				mcp: {
					tool: "get_calendar_coordinator_status",
					kind: "read",
					scope: "mcp:apps.read",
				},
			})
			.input(z.object({ id: z.string().uuid() }))
			.output(CalendarStatusSchema),
	});
