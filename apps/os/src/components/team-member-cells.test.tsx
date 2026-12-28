import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import type { Member } from "@tedix/api-contract/schemas/organization";
import { MemberActivityCell } from "./team-member-cells";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/format", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/format")>()),
	useOsFormattingPreferences: () => {},
}));

it("shows when a member was last active, never when they joined", async () => {
	const hoursAgo = (hours: number) =>
		new Date(Date.now() - hours * 3_600_000).toISOString();
	const joined = {
		status: "active",
		invitedAt: hoursAgo(72),
		inviteAcceptedAt: hoursAgo(48),
	};
	const host = document.createElement("div");
	const root = createRoot(host);
	const show = (lastActiveAt: string | null) =>
		act(async () =>
			root.render(
				<MemberActivityCell member={{ ...joined, lastActiveAt } as Member} />,
			),
		);
	try {
		await show(hoursAgo(3));
		expect(host.textContent).toMatch(/^Active 3h/);
		await show(null);
		expect(host.textContent).toBe("Last active not recorded");
	} finally {
		await act(async () => root.unmount());
	}
});
