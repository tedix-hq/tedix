import { act } from "react";
import { LOCAL_DEMO_TOKEN } from "@tedix/auth/local-demo";
import { createRoot, type Root } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const descope = vi.hoisted(() => ({
	authProviderProps: null as Record<string, unknown> | null,
	flowProps: null as Record<string, unknown> | null,
}));
const host = vi.hoisted(() => ({ kind: "tenant" }));

vi.mock("@/lib/local-inference", () => ({ isLocalSession: () => true }));
vi.mock("@/components/confirm-dialog", () => ({
	ConfirmDialog: ({
		open,
		onConfirm,
		onOpenChange,
	}: React.ComponentProps<
		typeof import("@/components/confirm-dialog").ConfirmDialog
	>) =>
		open ? (
			<>
				<button type="button" data-cancel onClick={() => onOpenChange(false)} />
				<button type="button" data-confirm onClick={onConfirm} />
			</>
		) : null,
}));

vi.mock("@descope/react-sdk/flows", () => ({
	AuthProvider: (props: Record<string, unknown>) => {
		descope.authProviderProps = props;
		return props.children as React.ReactNode;
	},
	Descope: (props: Record<string, unknown>) => {
		descope.flowProps = props;
		return <div data-descope-flow />;
	},
}));

// The provider guard resolves the lane from the hostname; drive it directly.
vi.mock("@/shared/os-tenant", () => ({
	resolveOsTenant: () => ({ kind: host.kind }),
}));

// The Kumo dialog adapter stays byte-identical across apps and portals its
// content; substitute a structural stand-in so the hook logic is what's under
// test.
vi.mock("@/components/kumo/dialog", () => ({
	Dialog: ({ open, children }: { open: boolean; children?: React.ReactNode }) =>
		open ? <div data-testid="step-up-dialog">{children}</div> : null,
	DialogContent: ({ children }: { children?: React.ReactNode }) => (
		<div>{children}</div>
	),
	DialogHeader: ({ children }: { children?: React.ReactNode }) => (
		<div>{children}</div>
	),
	DialogTitle: ({ children }: { children?: React.ReactNode }) => (
		<div>{children}</div>
	),
	DialogDescription: ({ children }: { children?: React.ReactNode }) => (
		<div>{children}</div>
	),
}));

import { useStepUpAuth } from "./step-up-auth";
import type { StepUpCallback } from "./step-up-auth-types";
import {
	captureDescopeContinuation,
	resetStepUpContinuationForTest,
	STEP_UP_RESUME_LOST_MESSAGE,
} from "./step-up-continuation";
import { useStepUpResume } from "./step-up-resume";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function Harness({
	onToken,
	onFailure,
	tenantId,
}: {
	onToken: StepUpCallback;
	onFailure: (message: string) => void;
	tenantId?: string;
}) {
	const { requireStepUp, StepUpDialog } = useStepUpAuth({
		onFailure,
		tenantId,
	});
	return (
		<>
			<button
				type="button"
				data-testid="guarded"
				onClick={() => requireStepUp(onToken)}
			/>
			<StepUpDialog />
		</>
	);
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	descope.authProviderProps = null;
	descope.flowProps = null;
	host.kind = "tenant";
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	resetStepUpContinuationForTest();
});

function clickGuarded() {
	act(() => {
		container
			.querySelector<HTMLButtonElement>('[data-testid="guarded"]')
			?.click();
	});
}

describe("useStepUpAuth", () => {
	it("runs the local action only after confirmation and never mounts Descope", () => {
		host.kind = "local";
		const onToken = vi.fn();
		const onFailure = vi.fn();
		act(() => {
			root.render(<Harness onToken={onToken} onFailure={onFailure} />);
		});

		clickGuarded();
		act(() =>
			container.querySelector<HTMLButtonElement>("[data-cancel]")!.click(),
		);
		expect(onToken).not.toHaveBeenCalled();
		clickGuarded();
		expect(onToken).not.toHaveBeenCalled();
		act(() =>
			container.querySelector<HTMLButtonElement>("[data-confirm]")!.click(),
		);
		expect(onToken).toHaveBeenCalledExactlyOnceWith(LOCAL_DEMO_TOKEN);
		expect(container.querySelector("[data-confirm]")).toBeNull();
		expect(onFailure).not.toHaveBeenCalled();
		expect(descope.authProviderProps).toBeNull();
		expect(descope.flowProps).toBeNull();
	});

	it("mounts the flow inside a broker-safe scoped provider", () => {
		act(() => {
			root.render(<Harness onToken={vi.fn()} onFailure={vi.fn()} />);
		});

		clickGuarded();

		expect(
			container.querySelector('[data-testid="step-up-dialog"]'),
		).not.toBeNull();
		const props = descope.authProviderProps;
		expect(props).not.toBeNull();
		// The OS session broker is the single credential/refresh owner: the
		// scoped mount persists nothing and rotates nothing (a second rotator
		// would trip refresh-family replay E064006). Cookie-via props are dead
		// config under persistTokens=false and must stay absent.
		expect(props).not.toHaveProperty("refreshTokenViaCookie");
		expect(props).not.toHaveProperty("sessionTokenViaCookie");
		expect(props).toMatchObject({
			autoRefresh: false,
			persistTokens: false,
		});
		expect(descope.flowProps).toMatchObject({ flowId: "step-up" });
	});

	it("binds the challenge to the resource organization's Descope tenant", () => {
		act(() => {
			root.render(
				<Harness onToken={vi.fn()} onFailure={vi.fn()} tenantId="org_acme" />,
			);
		});

		clickGuarded();

		expect(descope.flowProps).toMatchObject({
			flowId: "step-up",
			tenant: "org_acme",
		});
	});

	it("fails closed when the flow returns no session token", () => {
		const onToken = vi.fn();
		const onFailure = vi.fn();
		act(() => {
			root.render(<Harness onToken={onToken} onFailure={onFailure} />);
		});

		clickGuarded();
		const onSuccess = descope.flowProps?.onSuccess as (event: {
			detail: { sessionJwt?: string };
		}) => void;
		act(() => {
			onSuccess({ detail: {} });
		});

		expect(onToken).not.toHaveBeenCalled();
		expect(onFailure).toHaveBeenCalledTimes(1);
	});

	it("lets the operation report a lost return without a duplicate dialog error", () => {
		captureDescopeContinuation(
			"https://example.test/admin/api-keys?descope-login-flow=step-up",
		);
		const onFailure = vi.fn();

		function Operation() {
			const { failure } = useStepUpResume({
				key: "admin-api-keys:create",
				parse: String,
			});
			return <p>{failure}</p>;
		}

		act(() => {
			root.render(
				<>
					<Harness onToken={vi.fn()} onFailure={onFailure} />
					<Operation />
				</>,
			);
		});

		expect(container.textContent).toBe(STEP_UP_RESUME_LOST_MESSAGE);
		expect(onFailure).not.toHaveBeenCalled();
	});
});
