import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	remove: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		tedis: {
			listSessionStates: mocks.list,
			deleteSession: mocks.remove,
		},
	},
}));
import { TediSessions } from "./tedi-sessions";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const TEDI_ID = "00000000-0000-4000-8000-000000000001";

function state(
	sessionKey: string,
	title: string | null,
	deletedAt: string | null,
) {
	return {
		id: sessionKey,
		organizationId: "org_1",
		tediId: TEDI_ID,
		userId: "user:1",
		sessionKey,
		title,
		pinnedAt: null,
		deletedAt,
		lastSeenAt: null,
		createdAt: "2026-12-01T00:00:00.000Z",
		updatedAt: "2026-12-01T00:00:00.000Z",
	};
}

it("lists live sessions and deletes one only after confirming", async () => {
	mocks.list.mockResolvedValue({
		states: [
			state("agent:main:main", "Main chat", null),
			state("agent:main:old", "Old chat", "2026-12-02T00:00:00.000Z"),
		],
	});
	mocks.remove.mockResolvedValue({
		success: true,
		sessionKey: "agent:main:main",
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<TediSessions tediId={TEDI_ID} />
			</QueryClientProvider>,
		),
	);
	for (let i = 0; i < 5; i++) await act(async () => {});
	expect(host.textContent).toContain("Main chat");
	expect(host.textContent).not.toContain("Old chat");

	const open = host.querySelector<HTMLButtonElement>(
		'button[aria-label="Delete session Main chat"]',
	)!;
	await act(async () => open.click());
	for (let i = 0; i < 3; i++) await act(async () => {});
	expect(mocks.remove).not.toHaveBeenCalled();

	const confirm = [...document.body.querySelectorAll("button")].find(
		(b) => b.textContent === "Delete session",
	)!;
	await act(async () => confirm.click());
	for (let i = 0; i < 3; i++) await act(async () => {});
	expect(mocks.remove.mock.calls[0]?.[0]).toEqual({
		tediId: TEDI_ID,
		sessionKey: "agent:main:main",
	});
	act(() => root.unmount());
	host.remove();
});
