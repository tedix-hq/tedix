import { expect, test } from "bun:test";
import { profileAccount } from "./host-profile-read";

test("profileAccount ignores an empty id and falls back from an empty email", () => {
	expect(profileAccount({ id: "" })).toBeUndefined();
	expect(profileAccount({ id: "u1", email: "" })).toBe("u1");
});
