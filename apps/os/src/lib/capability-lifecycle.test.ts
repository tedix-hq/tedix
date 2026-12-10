import { expect, it, vi } from "vite-plus/test";
import { installOsCapabilityPageLifecycle } from "./capability-lifecycle";

it("disposes capabilities on logout or cross-tenant document exit", () => {
	const owner: {
		listener: ((event: { persisted?: boolean }) => void) | null;
	} = { listener: null };
	const target = {
		addEventListener: (
			_type: "pagehide",
			next: (event: { persisted?: boolean }) => void,
		) => {
			owner.listener = next;
		},
		removeEventListener: vi.fn(),
	};
	const dispose = vi.fn();
	installOsCapabilityPageLifecycle(target, dispose);
	owner.listener?.({ persisted: false });
	expect(dispose).toHaveBeenCalledOnce();
});
