import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const descope = vi.hoisted(() => ({
	authProviderProps: null as Record<string, unknown> | null,
	flowProps: null as Record<string, unknown> | null,
}));
const api = vi.hoisted(() => ({
	prepareFirstOsOrganization: vi.fn(),
}));

vi.mock("@/lib/api", () => api);

vi.mock("@descope/react-sdk/flows", () => ({
	AuthProvider: (props: Record<string, unknown>) => {
		descope.authProviderProps = props;
		return props.children as React.ReactNode;
	},
	SignUpOrInFlow: (props: Record<string, unknown>) => {
		descope.flowProps = props;
		return <div data-descope-flow />;
	},
}));

import {
	AccountAuthProvider,
	CredentialPostLoginScreen,
} from "./account-login-primitives";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	descope.authProviderProps = null;
	descope.flowProps = null;
	api.prepareFirstOsOrganization.mockReset();
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
});

it("leaves credential persistence and rotation exclusively to the broker", () => {
	act(() => {
		root.render(<AccountAuthProvider>{null}</AccountAuthProvider>);
	});

	const props = descope.authProviderProps;
	expect(props).not.toBeNull();
	expect(props).toMatchObject({
		autoRefresh: false,
		persistTokens: false,
	});
	expect(props).not.toHaveProperty("refreshTokenViaCookie");
	expect(props).not.toHaveProperty("sessionTokenViaCookie");
});

const loginForm = () => (
	<AccountAuthProvider>
		<CredentialPostLoginScreen
			title="Sign in"
			description="Continue to Tedix."
			redirectUrl={window.location.href}
			buildAction={() => "/authorize"}
		/>
	</AccountAuthProvider>
);

it("starts sign-in again after a failure, but never once an emailed link's code was sent", () => {
	vi.useFakeTimers();
	const link = "/login?intent=request-1&descope-login-flow=flow&t=code";
	const flow = () => container.querySelector("[data-descope-flow]");
	const alert = () => container.querySelector('[role="alert"]');
	const fail = () =>
		act(() => (descope.flowProps!.logger as Console).error("missing file"));
	const wait = () => act(() => vi.advanceTimersByTime(2_000));
	const open = () => {
		window.history.replaceState({}, "", link);
		act(() => root.render(loginForm()));
	};
	try {
		open();
		for (let retry = 0; retry < 2; retry += 1) {
			const before = flow();
			const script = document.createElement("script");
			script.id = "npmlib-descope_web-components-ui-1234";
			script.setAttribute("status", "error");
			container.append(script);
			fail();
			wait();
			expect(script.isConnected).toBe(false);
			expect(flow()).not.toBe(before);
			expect(alert()).toBeNull();
		}
		const last = flow();
		fail();
		wait();
		expect(flow()).toBe(last);
		expect(alert()).not.toBeNull();

		act(() => root.unmount());
		root = createRoot(container);
		open();
		const sent = flow();
		window.history.replaceState({}, "", "/login?intent=request-1");
		fail();
		wait();
		expect(flow()).toBe(sent);
		expect(alert()).not.toBeNull();
	} finally {
		vi.useRealTimers();
		vi.restoreAllMocks();
		window.history.replaceState({}, "", "/");
	}
});

it("reopens the emailed link when sign-in does not start, and still shows a late form", () => {
	vi.useFakeTimers();
	const replace = vi
		.spyOn(window.location, "replace")
		.mockImplementation(() => {});
	const link = "/login?intent=request-1&descope-login-flow=flow&t=code";
	window.history.replaceState({}, "", link);
	const opened = window.location.href;
	const visiblePage = () => container.querySelector("main:not([aria-hidden])");
	const press = (label: string) =>
		act(() =>
			[...container.querySelectorAll("button")]
				.find((button) => button.textContent === label)!
				.click(),
		);
	try {
		act(() => {
			root.render(loginForm());
		});
		// The sign-in service takes the one-time code out of the address.
		window.history.replaceState({}, "", "/login?intent=request-1");
		expect(container.querySelector('[role="alert"]')).toBeNull();

		act(() => vi.advanceTimersByTime(15_000));
		expect(visiblePage()?.querySelector('[role="alert"]')).not.toBeNull();
		press("Try again");
		expect(replace).toHaveBeenLastCalledWith(opened);
		press("Get a new link");
		expect(replace).toHaveBeenLastCalledWith(window.location.href);

		act(() =>
			(descope.flowProps!.onReady as (event: unknown) => void)({
				currentTarget: document.createElement("div"),
			}),
		);
		expect(container.querySelector('[role="alert"]')).toBeNull();
		expect(visiblePage()?.querySelector("[data-descope-flow]")).not.toBeNull();
	} finally {
		vi.useRealTimers();
		vi.restoreAllMocks();
		window.history.replaceState({}, "", "/");
	}
});

it("retires an open sign-in form before it can request a link for an expired intent", () => {
	vi.useFakeTimers();
	try {
		const expires = Math.floor(Date.now() / 1000) + 5;
		window.history.replaceState(
			{},
			"",
			`/login?intent=request-1&expires=${expires}`,
		);
		act(() => root.render(loginForm()));
		expect(container.querySelector("[data-descope-flow]")).not.toBeNull();
		act(() => vi.advanceTimersByTime(5000));
		expect(container.querySelector("[data-descope-flow]")).toBeNull();
		expect(container.textContent).toContain("Start sign-in again");
	} finally {
		vi.useRealTimers();
		window.history.replaceState({}, "", "/");
	}
});

it("replaces provider success in the requesting tab only for its own email link", () => {
	let channel:
		| { name: string; onmessage?: (event: { data: string }) => void }
		| undefined;
	vi.stubGlobal(
		"BroadcastChannel",
		class {
			constructor(public name: string) {
				channel = this;
			}
			close() {}
		},
	);
	try {
		window.history.replaceState({}, "", "/login?intent=request-1");
		act(() => root.render(loginForm()));
		expect(channel?.name).toBe("tedix-sign-in:request-1");
		act(() => channel?.onmessage?.({ data: "checking" }));
		expect(container.querySelector("[data-descope-flow]")).toBeNull();
		expect(container.textContent).toContain("Continue in the tab");
	} finally {
		vi.unstubAllGlobals();
		window.history.replaceState({}, "", "/");
	}
});
