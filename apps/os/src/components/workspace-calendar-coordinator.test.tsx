import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import {
	CalendarPreview,
	declaredCalendarTools,
	type BoundCalendarResource,
} from "./workspace-calendar-coordinator";
const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const RESOURCE = "22222222-2222-4222-8222-222222222222";
const ACCOUNT = "33333333-3333-4333-8333-333333333333";
const resource = {
	id: RESOURCE,
	workspaceId: WORKSPACE,
	connectionInstanceId: ACCOUNT,
	personalOwnerUserId: "owner",
	providerResourceId: "calendar",
	name: "Agency meetings",
	connectionScope: "user",
	resourceType: "calendar",
	status: "active",
} as BoundCalendarResource;
describe("calendar coordinator privacy and consent", () => {
	it("projects only declared tools into the personal consent review", () => {
		expect(
			declaredCalendarTools(
				"---\ncapabilities:\n  mcp:\n    calendar: [list_events, create_event]\n---\n# Coordinate",
			),
		).toEqual(["list_events", "create_event"]);
	});

	it("renders a private blocker preview without source event IDs or payload JSON", () => {
		const plan = {
			id: "plan",
			configurationId: "config",
			configurationRevision: 1,
			purpose: "reconcile",
			complete: true,
			createdAt: "2026-10-06",
			window: { start: "2026-10-06T00:00:00Z", end: "2026-10-07T00:00:00Z" },
			conflicts: [],
			snapshotFingerprints: {},
			actions: [
				{
					id: "action",
					kind: "create",
					destinationKey: RESOURCE,
					sourceKey: "private-source-event",
					sourceRouteKey: "source",
					sourceEventId: "secret-meeting-id",
					sourceRevision: null,
					destinationEventId: "new",
					expectedDestinationRevision: null,
					ownership: "platform",
					before: null,
					after: { start: "2026-10-06T10:00:00Z", end: "2026-10-06T11:00:00Z" },
				},
			],
		} as Parameters<typeof CalendarPreview>[0]["plan"];
		const html = renderToStaticMarkup(
			<CalendarPreview plan={plan} resources={[resource]} />,
		);
		expect(html).toContain("Agency meetings");
		expect(html).toContain("has not changed any calendar");
		expect(html).toContain("Add Busy blocker");
		expect(html).not.toContain("secret-meeting-id");
		expect(html).not.toContain("private-source-event");
	});
});
