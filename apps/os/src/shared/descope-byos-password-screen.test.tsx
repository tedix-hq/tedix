import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import {
	TedixByosPasswordScreen,
	type ByosPasswordScreenContract,
} from "./descope-byos-password-screen";
import type { DescopeByosContext } from "./descope-byos-contract";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});
afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.restoreAllMocks();
});
const signIn: ByosPasswordScreenContract = {
	mode: "sign-in",
	submit: "sign-in",
	forgotPassword: "reset",
	back: "back",
	fields: { loginId: "email", password: "password" },
};
const setup: ByosPasswordScreenContract = {
	mode: "set",
	submit: "set",
	fields: { newPassword: "newPassword_noPolicyOverrides" },
};
function input(name: string) {
	return container.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
}
async function fill(name: string, value: string) {
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			window.HTMLInputElement.prototype,
			"value",
		)!.set!.call(input(name), value);
		input(name).dispatchEvent(new Event("input", { bubbles: true }));
	});
}
async function submit() {
	await act(async () => {
		container
			.querySelector("form")!
			.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
	});
}
function render(
	contract = signIn,
	context: DescopeByosContext = {},
	next = vi.fn().mockResolvedValue({}),
) {
	act(() =>
		root.render(
			<TedixByosPasswordScreen
				contract={contract}
				context={context}
				next={next}
			/>,
		),
	);
	return next;
}

describe("TedixByosPasswordScreen", () => {
	it("sends only declared credentials, clears the password and allows retry on context error", async () => {
		const next = render(signIn, { form: { extraneous: "not an output" } });
		await fill("email", " reviewer@example.com ");
		await fill("password", " Password123! ");
		await submit();
		expect(next).toHaveBeenCalledWith("sign-in", {
			email: "reviewer@example.com",
			password: " Password123! ",
		});
		expect(input("password").value).toBe("");
		const button = container.querySelector<HTMLButtonElement>(
			"button[type=submit]",
		)!;
		expect(button.disabled).toBe(true);
		render(
			signIn,
			{ error: { text: "Password123! leaked provider text" } },
			next,
		);
		expect(container.textContent).not.toContain("Password123!");
		expect(button.disabled).toBe(false);
	});
	it("does not advance empty passwords or invalid email", async () => {
		const next = render();
		await fill("email", "reviewer@example.com");
		await submit();
		expect(next).not.toHaveBeenCalled();
		await fill("email", "bad");
		await fill("password", "Password123!");
		await submit();
		expect(next).not.toHaveBeenCalled();
	});
	it("requires matching passwords that satisfy the BYOS policy", async () => {
		const next = render(setup, {
			data: { passwordPolicy: { minLength: "12", disallowedChars: "$" } },
		});
		async function tryPassword(password: string, confirmation = password) {
			await fill("newPassword_noPolicyOverrides", password);
			await fill("passwordConfirmation", confirmation);
			await submit();
		}
		await tryPassword("Password!123", "Password!124");
		expect(next).not.toHaveBeenCalled();
		await tryPassword("Password!12");
		expect(next).not.toHaveBeenCalled();
		await tryPassword("Password$123");
		expect(next).not.toHaveBeenCalled();
		expect(container.textContent).not.toContain("Password$123");
		await tryPassword("Password!123");
		expect(next).toHaveBeenCalledWith("set", {
			newPassword_noPolicyOverrides: "Password!123",
		});
		expect(input("passwordConfirmation").value).toBe("");
	});
	it("sends replacement fields without confirmation or accumulated context", async () => {
		const contract: ByosPasswordScreenContract = {
			mode: "replace",
			submit: "replace",
			fields: { oldPassword: "password", newPassword: "newPassword" },
		};
		const next = render(contract);
		await fill("password", "OldPassword!");
		await fill("newPassword", "NewPassword!");
		await fill("passwordConfirmation", "NewPassword!");
		await submit();
		expect(next).toHaveBeenCalledWith("replace", {
			password: "OldPassword!",
			newPassword: "NewPassword!",
		});
	});
	it("sends only email when requesting a reset", async () => {
		const next = render({
			mode: "reset",
			submit: "send-reset",
			fields: { loginId: "email" },
		});
		expect(container.querySelector("input[type=password]")).toBeNull();
		await fill("email", "reviewer@example.com");
		await submit();
		expect(next).toHaveBeenCalledWith("send-reset", {
			email: "reviewer@example.com",
		});
	});
	it("does not disclose provider errors or rejected form contents in logs", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const next = vi
			.fn()
			.mockRejectedValue(new Error("Password123! provider payload"));
		render(signIn, {}, next);
		await fill("email", "reviewer@example.com");
		await fill("password", "Password123!");
		await submit();
		expect(next).toHaveBeenCalledOnce();
		expect(log).not.toHaveBeenCalled();
		expect(container.textContent).not.toContain("Password123!");
		expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy();
		expect(
			container.querySelector<HTMLButtonElement>("button[type=submit]")!
				.disabled,
		).toBe(false);
	});
	it.each([
		["reset", "Forgot password"],
		["back", "Continue by email"],
	])("clears credentials without sending them on %s", async (action, label) => {
		const next = render({ ...signIn, backLabel: "Continue by email" });
		await fill("email", "reviewer@example.com");
		await fill("password", "Password123!");
		await act(async () => {
			[...container.querySelectorAll("button")]
				.find((button) => button.textContent?.includes(label))!
				.click();
		});
		expect(next).toHaveBeenCalledExactlyOnceWith(action, {});
		expect(input("password").value).toBe("");
	});
});
