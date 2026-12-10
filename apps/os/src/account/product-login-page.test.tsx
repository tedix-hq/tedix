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

import { ProductLoginPage } from "./product-login-page";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	descope.authProviderProps = null;
	descope.flowProps = null;
	api.prepareFirstOsOrganization.mockReset();
	// resolveProductLoginIntent reads window.location.href; a valid intent is
	// required or ProductLoginPage renders the invalid-request page with no
	// AuthProvider to inspect.
	window.history.replaceState(
		{},
		"",
		"/login?intent=request_1234567890abcdefghij",
	);
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	window.history.replaceState({}, "", "/");
});

it("emits credentials once without making the SDK a second session owner", () => {
	act(() => {
		root.render(<ProductLoginPage />);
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
