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
				description:
					"List connected accounts supported by calendar coordination.",
				method: "GET",
				path: "/accounts",
				mcp: {
					hidden: true,
					retired: true,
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
				description:
					"List calendars available through the selected connected account.",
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
				description: "List the calendar coordinators visible to the caller.",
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
				description:
					"Save which calendars the coordinator reconciles and how it should handle changes.",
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
				description: "Activate a saved calendar coordinator.",
				method: "POST",
				path: "/{id}/activate",
				mcp: {
					hidden: true,
					retired: true,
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
				description:
					"Deactivate a calendar coordinator and stop its automatic reconciliation.",
				method: "POST",
				path: "/{id}/deactivate",
				mcp: {
					hidden: true,
					retired: true,
					tool: "deactivate_calendar_coordinator",
					kind: "destructive",
					scope: "mcp:apps.admin",
				},
			})
			.input(CalendarConfigRevisionSchema)
			.output(CalendarConfigurationSchema),
		preview: oc
			.route({
				description: "Preview the calendar changes reconciliation would make.",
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
				description:
					"Apply the calendar changes in a reviewed reconciliation plan.",
				method: "POST",
				path: "/{id}/apply",
				mcp: {
					hidden: true,
					retired: true,
					tool: "apply_calendar_reconciliation",
					kind: "destructive",
					scope: "mcp:apps.admin",
				},
			})
			.input(CalendarConfigRevisionSchema.extend({ planId: z.string().uuid() }))
			.output(CalendarReceiptSchema),
		previewCompensation: oc
			.route({
				description:
					"Preview the corrections available for a previous calendar reconciliation.",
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
				description:
					"Apply the reviewed corrections for a previous calendar reconciliation.",
				method: "POST",
				path: "/{id}/compensate",
				mcp: {
					hidden: true,
					retired: true,
					tool: "compensate_calendar_reconciliation",
					kind: "destructive",
					scope: "mcp:apps.admin",
				},
			})
			.input(CalendarConfigRevisionSchema.extend({ planId: z.string().uuid() }))
			.output(CalendarReceiptSchema),
		recover: oc
			.route({
				description:
					"Recover a calendar coordinator reconciliation after an interrupted run.",
				method: "POST",
				path: "/{id}/recover",
				mcp: {
					hidden: true,
					retired: true,
					tool: "recover_calendar_reconciliation",
					kind: "write",
					scope: "mcp:apps.write",
				},
			})
			.input(CalendarConfigRevisionSchema.extend({ planId: z.string().uuid() }))
			.output(CalendarReceiptSchema),
		reconcileSubscription: oc
			.route({
				description:
					"Reconcile calendar changes reported by a provider subscription.",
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
				description:
					"Read a calendar coordinator’s configuration and latest reconciliation status.",
				method: "GET",
				path: "/{id}",
				mcp: {
					hidden: true,
					retired: true,
					tool: "get_calendar_coordinator_status",
					kind: "read",
					scope: "mcp:apps.read",
				},
			})
			.input(z.object({ id: z.string().uuid() }))
			.output(CalendarStatusSchema),
	});
