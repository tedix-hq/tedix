import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import {
	membersListQueryOptions,
	userProfileQueryOptions,
} from "@/lib/query-options/admin";
import { WorkStartApprovalRequestForm } from "./work-start-approval-request-form";

vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({ data: { organization: { id: "org" } } }),
}));

vi.mock("@/components/kumo/responsive-form-surface", () => ({
	ResponsiveFormSurface: ({ children }: { children: React.ReactNode }) =>
		children,
}));

vi.mock("./work-operations-shared", async (importOriginal) => ({
	...(await importOriginal<typeof import("./work-operations-shared")>()),
	OperationPicker: ({
		label,
		options,
	}: {
		label: string;
		options: { value: string; label: string }[];
	}) => (
		<select aria-label={label}>
			{options.map((option) => (
				<option key={option.value} value={option.value}>
					{option.label}
				</option>
			))}
		</select>
	),
}));

it("offers the other person even when they share the requester's name", () => {
	const client = new QueryClient();
	client.setQueryData(userProfileQueryOptions().queryKey, {
		id: "requester",
		email: "requester@example.test",
		name: "Alex",
		avatarUrl: null,
		revision: 0,
		updatedAt: "2026-12-01T00:00:00.000Z",
		welcomeCompleted: true,
	});
	client.setQueryData(
		membersListQueryOptions({
			organizationId: "org",
			limit: 100,
			offset: 0,
		}).queryKey,
		{
			data: ["requester", "peer"].map((id) => ({
				id: `member-${id}`,
				organizationId: "org",
				userId: id,
				descopeUserId: `${id}-login`,
				name: "Alex",
				email: `${id}@example.test`,
				avatarUrl: null,
				role: "member" as const,
				status: "active" as const,
				customPermissions: null,
				invitedAt: null,
				invitedBy: null,
				inviteAcceptedAt: null,
				lastActiveAt: null,
				createdAt: null,
				updatedAt: "2026-12-01T00:00:00.000Z",
			})),
			pagination: { limit: 100, offset: 0, total: 2, hasMore: false },
		},
	);

	const markup = renderToStaticMarkup(
		<QueryClientProvider client={client}>
			<WorkStartApprovalRequestForm
				authorityOptions={[]}
				onProposed={vi.fn()}
			/>
		</QueryClientProvider>,
	);
	const host = document.createElement("div");
	host.innerHTML = markup;
	const picker = host.querySelector<HTMLSelectElement>(
		'[aria-label="Choose a person"]',
	);
	expect(Array.from(picker?.options ?? [], (option) => option.value)).toEqual([
		"peer-login",
	]);
});
