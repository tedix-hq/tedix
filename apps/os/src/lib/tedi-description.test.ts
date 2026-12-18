import { expect, test } from "vite-plus/test";
import { tediRoleLabel } from "./tedi-description";

test("falls back to the display name when the persona role is empty", () => {
	expect(
		tediRoleLabel({ personality: "role: **", displayName: "Ada", name: "ada" }),
	).toBe("Ada");
});

test("skips an empty role before a valid explicit role", () => {
	expect(
		tediRoleLabel({
			personality: "role: **\n- **Role:** Analyst",
			displayName: "Ada",
			name: "ada",
		}),
	).toBe("Analyst");
});

test("caps an explicit role at 80 characters including the ellipsis", () => {
	const role = "a".repeat(200);
	expect(
		tediRoleLabel({
			personality: `role: ${role}`,
			displayName: "Ada",
			name: "ada",
		}),
	).toBe(`${role.slice(0, 79)}…`);
});
