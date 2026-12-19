import { env } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";
import {
	tenantWorkflowModuleSource,
	TENANT_COMPATIBILITY_FLAGS,
} from "./runner";
import { COMPATIBILITY_DATE } from "./runner-context";
import { WORKFLOW_FETCH_GATE_MODULE } from "./runner-fetch-gate";
import { WORKFLOW_CONTEXT_MODULE } from "./runner-workflow-context";

// Tenant code that probes each network authority the gate must remove. It
// imports the call context only to open a step for the upgrade checks; real
// tenant imports are rejected at admission.
const PROBE_SOURCE = `import { workflowCallContext } from "./workflow-context.js";
const code = (error) => String(error && error.message).split(":")[0];
const attempt = async (probe) => {
  try {
    await probe();
    return "allowed";
  } catch (error) {
    return code(error);
  }
};
let startupWebSocket = "allowed";
try { new WebSocket("wss://gate.example"); } catch (error) { startupWebSocket = code(error); }
export default {
  async fetch() {
    const globalPrototype = Object.getPrototypeOf(globalThis);
    const step = { enabled: true, phase: "run", pendingOperations: new Set() };
    const inStep = (init) =>
      attempt(() => workflowCallContext.run(step, () => fetch("https://gate.example", init)));
    try { globalThis.WebSocket = function Restored() {}; } catch {}
    try { delete globalThis.caches; } catch {}
    return Response.json({
      startupWebSocket,
      webSocket: await attempt(() => new WebSocket("wss://gate.example")),
      prototypeWebSocket: await attempt(() => new globalPrototype.WebSocket("wss://gate.example")),
      webSocketPair: await attempt(() => new WebSocketPair()),
      prototypeWebSocketPair: await attempt(() => new globalPrototype.WebSocketPair()),
      eventSource: await attempt(() => new EventSource("https://gate.example")),
      prototypeEventSource: await attempt(() => new globalPrototype.EventSource("https://gate.example")),
      sendBeacon: await attempt(() => navigator.sendBeacon("https://gate.example", "x")),
      prototypeSendBeacon: await attempt(() =>
        Object.getPrototypeOf(navigator).sendBeacon.call(navigator, "https://gate.example", "x")),
      caches: await attempt(() => caches.default),
      prototypeCaches: await attempt(() => globalPrototype.caches.open("tenant")),
      fetchOutsideStep: await attempt(() => fetch("https://gate.example")),
      upgradeHeaderInStep: await inStep({ headers: { upgrade: "websocket" } }),
      socketKeyInStep: await inStep({ headers: { "sec-websocket-key": "dGVuYW50" } }),
      globalPrototypeFrozen: Object.isFrozen(globalPrototype),
    });
  },
};`;

it("an installed tenant gate keeps WebSocket, EventSource, sendBeacon, Cache API, and socket upgrades blocked", async () => {
	const worker = env.LOADER.get("workflow-fetch-gate-probe", () => ({
		compatibilityDate: COMPATIBILITY_DATE,
		compatibilityFlags: TENANT_COMPATIBILITY_FLAGS,
		mainModule: "workflow.js",
		modules: {
			"workflow.js": tenantWorkflowModuleSource(PROBE_SOURCE),
			"workflow-context.js": WORKFLOW_CONTEXT_MODULE,
			"workflow-fetch-gate.js": WORKFLOW_FETCH_GATE_MODULE,
		},
		globalOutbound: null,
	}));

	const response = await worker
		.getEntrypoint()
		.fetch("https://gate.example/probe");

	const socket = "WORKFLOW_WEBSOCKET_DISABLED";
	const eventSource = "WORKFLOW_EVENT_SOURCE_DISABLED";
	const beacon = "WORKFLOW_BEACON_DISABLED";
	const cache = "WORKFLOW_CACHE_API_DISABLED";
	expect(await response.json()).toEqual({
		startupWebSocket: socket,
		webSocket: socket,
		prototypeWebSocket: socket,
		webSocketPair: socket,
		prototypeWebSocketPair: socket,
		eventSource,
		prototypeEventSource: eventSource,
		sendBeacon: beacon,
		prototypeSendBeacon: beacon,
		caches: cache,
		prototypeCaches: cache,
		fetchOutsideStep: "WORKFLOW_NETWORK_OUTSIDE_STEP",
		upgradeHeaderInStep: socket,
		socketKeyInStep: socket,
		globalPrototypeFrozen: true,
	});
});
