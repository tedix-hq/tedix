import { WORKFLOW_FETCH_GATE_FACTORY_SOURCE } from "./runner-fetch-gate-factory";
import { WORKFLOW_SANDBOX_PRIMITIVES_SOURCE } from "./runner-sandbox-primitives";

/**
 * Install the step-context gate before any tenant module body statements run.
 * OutboundProxy remains the actual outbound/credential policy; this gate only
 * enforces the durable execution boundary.
 */
export const WORKFLOW_FETCH_GATE_MODULE = `import { NonRetryableError } from "cloudflare:workflows";
import { workflowCallContext } from "./workflow-context.js";

${WORKFLOW_SANDBOX_PRIMITIVES_SOURCE}const platformFetch = globalThis.fetch.bind(globalThis);
${WORKFLOW_FETCH_GATE_FACTORY_SOURCE}

function workflowWebSocketError() {
  return new NonRetryableError(
    "WORKFLOW_WEBSOCKET_DISABLED: streaming socket lifetimes cannot be bounded by a durable workflow step",
    "WorkflowWebSocketDisabledError",
  );
}

export function workflowRequestHost(request) {
  return new NativeURL(request.url).host;
}

function prepareWorkflowRequestArgs(args) {
  const request = new NativeRequest(args[0], args[1]);
  const upgrade = apply(nativeHeadersGet, request.headers, ["upgrade"]);
  const hasSocketKey = apply(nativeHeadersHas, request.headers, ["sec-websocket-key"]);
  if ((upgrade && workflowString(upgrade).toLowerCase() === "websocket") || hasSocketKey) {
    throw workflowWebSocketError();
  }
  return [request];
}

const MAX_WORKFLOW_FETCH_RESPONSE_BYTES = 8 * 1024 * 1024;
async function validateWorkflowFetchResponse(response) {
  const socket = response && response.webSocket;
  if (socket && nativeWebSocketClose) {
    try {
      apply(nativeWebSocketClose, socket, [1000, "workflow socket disabled"]);
    } catch {}
  }
  if (socket) throw workflowWebSocketError();
  const contentLength = apply(nativeHeadersGet, response.headers, ["content-length"]);
  if (contentLength && workflowNumber(contentLength) > MAX_WORKFLOW_FETCH_RESPONSE_BYTES) {
	if (response.body) {
		try {
			await apply(nativeReadableStreamCancel, response.body, ["workflow response too large"]);
		} catch {}
	}
    throw new NonRetryableError(
      "WORKFLOW_FETCH_RESPONSE_TOO_LARGE: response exceeds the 8 MiB durable step boundary",
      "WorkflowFetchResponseTooLargeError",
    );
  }
  if (!response.body) {
    return new NativeResponse(null, {
      status: response.status,
      statusText: response.statusText,
      headers: new NativeHeaders(response.headers),
    });
  }
  const reader = apply(nativeReadableStreamGetReader, response.body, []);
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const part = await apply(nativeReaderRead, reader, []);
      if (part.done) break;
      const chunk = part.value instanceof NativeUint8Array
        ? part.value
        : new NativeUint8Array(part.value);
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_WORKFLOW_FETCH_RESPONSE_BYTES) {
        try {
          await apply(nativeReaderCancel, reader, ["workflow response too large"]);
        } catch {}
        throw new NonRetryableError(
          "WORKFLOW_FETCH_RESPONSE_TOO_LARGE: response exceeds the 8 MiB durable step boundary",
          "WorkflowFetchResponseTooLargeError",
        );
      }
      pushWorkflowArray(chunks, chunk);
    }
	} catch (error) {
		try {
			await apply(nativeReaderCancel, reader, ["workflow response materialization failed"]);
		} catch {}
		throw error;
  } finally {
    try {
      apply(nativeReaderReleaseLock, reader, []);
    } catch {}
  }
  const body = new NativeUint8Array(totalBytes);
  let offset = 0;
  for (let index = 0; index < chunks.length; index++) {
    apply(nativeUint8ArraySet, body, [chunks[index], offset]);
    offset += chunks[index].byteLength;
  }
  return new NativeResponse(totalBytes === 0 ? null : body, {
    status: response.status,
    statusText: response.statusText,
    headers: new NativeHeaders(response.headers),
  });
}

const gatedFetch = createWorkflowFetchGate(
  () => workflowCallContext.getStore(),
  platformFetch,
  () => new NonRetryableError(
    "WORKFLOW_NETWORK_OUTSIDE_STEP: direct fetch() must run inside a step.do callback or rollback handler",
    "WorkflowNetworkOutsideStepError",
  ),
  createWorkflowOperation,
  trackWorkflowOperation,
  rejectWorkflowPromise,
	prepareWorkflowRequestArgs,
	validateWorkflowFetchResponse,
);

const blockedCaches = createWorkflowProxy({}, {
  get() {
    throw new NonRetryableError(
      "WORKFLOW_CACHE_API_DISABLED: tenant workflows must persist durable state through step outputs or artifacts",
      "WorkflowCacheApiDisabledError",
    );
  },
});

function BlockedWorkflowWebSocket() {
  throw workflowWebSocketError();
}

function BlockedWorkflowEventSource() {
  throw new NonRetryableError(
    "WORKFLOW_EVENT_SOURCE_DISABLED: streaming event lifetimes cannot be bounded by a durable workflow step",
    "WorkflowEventSourceDisabledError",
  );
}

function BlockedWorkflowWebSocketPair() {
  throw workflowWebSocketError();
}

function blockedWorkflowBeacon() {
  throw new NonRetryableError(
    "WORKFLOW_BEACON_DISABLED: fire-and-forget network calls are incompatible with durable workflow evidence",
    "WorkflowBeaconDisabledError",
  );
}

function hardenWorkflowPrimordials() {
  // Error.prototype.name becomes non-writable when the primordial is frozen.
  // Cloudflare's NonRetryableError constructor assigns this.name, so give its
  // immediate prototype a writable shadow before freezing the parent chain.
  // The constructor then creates an own property without weakening Error itself.
  const nonRetryableNameDescriptor = apply(nativeGetOwnPropertyDescriptor, NativeObject, [NonRetryableError.prototype, "name"]);
  if (!nonRetryableNameDescriptor || nonRetryableNameDescriptor.configurable === true) {
    apply(nativeDefineProperty, NativeObject, [NonRetryableError.prototype, "name", {
      value: "NonRetryableError",
      writable: true,
      configurable: false,
      enumerable: false,
    }]);
  }
  const values = [
    NativePromise, NativePromise.prototype,
    NativeArray, NativeArray.prototype,
    NativeObject, NativeObject.prototype,
    NativeFunction, NativeFunction.prototype,
    NativeRegExp, NativeRegExp.prototype,
    NativeString, NativeString.prototype,
    NativeNumber, NativeNumber.prototype,
    NativeBoolean, NativeBoolean.prototype,
    NativeDate, NativeDate.prototype,
    NativeMap, NativeMap.prototype,
    NativeSet, NativeSet.prototype,
    NativeError, NativeError.prototype,
    NativeTypeError, NativeTypeError.prototype,
    NativeSymbol, NativeSymbol.prototype,
    NativeHeaders, NativeHeaders.prototype,
    NativeRequest, NativeRequest.prototype,
    NativeURL, NativeURL.prototype,
    NativeResponse, NativeResponse.prototype,
		NativeReadableStream, NativeReadableStream.prototype,
		NativeReadableStreamDefaultReader,
		NativeReadableStreamDefaultReader.prototype,
    NativeWebSocket, NativeWebSocket && NativeWebSocket.prototype,
		NativeWebSocketPair, NativeWebSocketPair && NativeWebSocketPair.prototype,
    NativeEventSource, NativeEventSource && NativeEventSource.prototype,
		NativeNavigator, nativeNavigatorPrototype,
    NativeTextEncoder, NativeTextEncoder.prototype,
    NativeUint8Array, NativeUint8Array.prototype,
		// The constructor is frozen, while its prototype keeps the writable name
		// shadow installed above so valid instances can assign an own name.
		NonRetryableError,
    NativeJson, NativeReflect,
		BlockedWorkflowWebSocket, BlockedWorkflowWebSocket.prototype,
		BlockedWorkflowEventSource, BlockedWorkflowEventSource.prototype,
		BlockedWorkflowWebSocketPair, BlockedWorkflowWebSocketPair.prototype,
		blockedWorkflowBeacon,
		nativeGlobalPrototype,
  ];
  for (let index = 0; index < values.length; index++) {
    apply(nativeObjectFreeze, NativeObject, [values[index]]);
  }
}

export function installWorkflowFetchGate() {
	const prototypeFetchDescriptor = apply(nativeGetOwnPropertyDescriptor, NativeObject, [nativeGlobalPrototype, "fetch"]);
	if (prototypeFetchDescriptor && prototypeFetchDescriptor.configurable === false && prototypeFetchDescriptor.writable !== true && prototypeFetchDescriptor.value !== gatedFetch) {
		throw new NonRetryableError(
			"WORKFLOW_FETCH_GATE_UNAVAILABLE: the tenant prototype fetch authority could not be disabled",
			"WorkflowFetchGateUnavailableError",
		);
	}
	apply(nativeDefineProperty, NativeObject, [nativeGlobalPrototype, "fetch", {
		value: gatedFetch,
		writable: false,
		configurable: false,
		enumerable: prototypeFetchDescriptor ? prototypeFetchDescriptor.enumerable : true,
	}]);
	const descriptor = apply(nativeGetOwnPropertyDescriptor, NativeObject, [globalThis, "fetch"]);
	apply(nativeDefineProperty, NativeObject, [globalThis, "fetch", {
    value: gatedFetch,
    writable: false,
    configurable: false,
    enumerable: descriptor ? descriptor.enumerable : true,
  }]);
	const cacheDescriptor = apply(nativeGetOwnPropertyDescriptor, NativeObject, [globalThis, "caches"]);
  if (cacheDescriptor && cacheDescriptor.configurable === false && cacheDescriptor.writable !== true) {
    throw new NonRetryableError(
      "WORKFLOW_CACHE_GATE_UNAVAILABLE: the tenant cache authority could not be disabled",
      "WorkflowCacheGateUnavailableError",
    );
  }
	apply(nativeDefineProperty, NativeObject, [globalThis, "caches", {
    value: blockedCaches,
    writable: false,
    configurable: false,
    enumerable: cacheDescriptor ? cacheDescriptor.enumerable : true,
  }]);
	const prototypeCacheDescriptor = apply(nativeGetOwnPropertyDescriptor, NativeObject, [nativeGlobalPrototype, "caches"]);
	if (prototypeCacheDescriptor && prototypeCacheDescriptor.configurable === false && prototypeCacheDescriptor.writable !== true && prototypeCacheDescriptor.value !== blockedCaches) {
		throw new NonRetryableError(
			"WORKFLOW_CACHE_GATE_UNAVAILABLE: the tenant prototype cache authority could not be disabled",
			"WorkflowCacheGateUnavailableError",
		);
	}
	apply(nativeDefineProperty, NativeObject, [nativeGlobalPrototype, "caches", {
		value: blockedCaches,
		writable: false,
		configurable: false,
		enumerable: prototypeCacheDescriptor ? prototypeCacheDescriptor.enumerable : true,
	}]);
	const webSocketDescriptor = apply(nativeGetOwnPropertyDescriptor, NativeObject, [globalThis, "WebSocket"]);
	if (webSocketDescriptor && webSocketDescriptor.configurable === false && webSocketDescriptor.writable !== true && webSocketDescriptor.value !== BlockedWorkflowWebSocket) {
		throw new NonRetryableError(
			"WORKFLOW_WEBSOCKET_GATE_UNAVAILABLE: the tenant WebSocket authority could not be disabled",
			"WorkflowWebSocketGateUnavailableError",
		);
	}
	apply(nativeDefineProperty, NativeObject, [globalThis, "WebSocket", {
		value: BlockedWorkflowWebSocket,
		writable: false,
		configurable: false,
		enumerable: webSocketDescriptor ? webSocketDescriptor.enumerable : true,
	}]);
	const prototypeWebSocketDescriptor = apply(nativeGetOwnPropertyDescriptor, NativeObject, [nativeGlobalPrototype, "WebSocket"]);
	if (prototypeWebSocketDescriptor && prototypeWebSocketDescriptor.configurable === false && prototypeWebSocketDescriptor.writable !== true && prototypeWebSocketDescriptor.value !== BlockedWorkflowWebSocket) {
		throw new NonRetryableError(
			"WORKFLOW_WEBSOCKET_GATE_UNAVAILABLE: the tenant prototype WebSocket authority could not be disabled",
			"WorkflowWebSocketGateUnavailableError",
		);
	}
	apply(nativeDefineProperty, NativeObject, [nativeGlobalPrototype, "WebSocket", {
		value: BlockedWorkflowWebSocket,
		writable: false,
		configurable: false,
		enumerable: prototypeWebSocketDescriptor ? prototypeWebSocketDescriptor.enumerable : true,
	}]);
	if (NativeWebSocket && NativeWebSocket.prototype) {
		apply(nativeDefineProperty, NativeObject, [NativeWebSocket.prototype, "constructor", {
			value: BlockedWorkflowWebSocket,
			writable: false,
			configurable: false,
			enumerable: false,
		}]);
	}
	const webSocketPairDescriptor = apply(nativeGetOwnPropertyDescriptor, NativeObject, [globalThis, "WebSocketPair"]);
	if (webSocketPairDescriptor && webSocketPairDescriptor.configurable === false && webSocketPairDescriptor.writable !== true && webSocketPairDescriptor.value !== BlockedWorkflowWebSocketPair) {
		throw new NonRetryableError(
			"WORKFLOW_WEBSOCKET_GATE_UNAVAILABLE: the tenant WebSocketPair authority could not be disabled",
			"WorkflowWebSocketGateUnavailableError",
		);
	}
	apply(nativeDefineProperty, NativeObject, [globalThis, "WebSocketPair", {
		value: BlockedWorkflowWebSocketPair,
		writable: false,
		configurable: false,
		enumerable: webSocketPairDescriptor ? webSocketPairDescriptor.enumerable : true,
	}]);
	const prototypeWebSocketPairDescriptor = apply(nativeGetOwnPropertyDescriptor, NativeObject, [nativeGlobalPrototype, "WebSocketPair"]);
	if (prototypeWebSocketPairDescriptor && prototypeWebSocketPairDescriptor.configurable === false && prototypeWebSocketPairDescriptor.writable !== true && prototypeWebSocketPairDescriptor.value !== BlockedWorkflowWebSocketPair) {
		throw new NonRetryableError(
			"WORKFLOW_WEBSOCKET_GATE_UNAVAILABLE: the tenant prototype WebSocketPair authority could not be disabled",
			"WorkflowWebSocketGateUnavailableError",
		);
	}
	apply(nativeDefineProperty, NativeObject, [nativeGlobalPrototype, "WebSocketPair", {
		value: BlockedWorkflowWebSocketPair,
		writable: false,
		configurable: false,
		enumerable: prototypeWebSocketPairDescriptor ? prototypeWebSocketPairDescriptor.enumerable : true,
	}]);
	const eventSourceDescriptor = apply(nativeGetOwnPropertyDescriptor, NativeObject, [globalThis, "EventSource"]);
	if (eventSourceDescriptor && eventSourceDescriptor.configurable === false && eventSourceDescriptor.writable !== true && eventSourceDescriptor.value !== BlockedWorkflowEventSource) {
		throw new NonRetryableError(
			"WORKFLOW_EVENT_SOURCE_GATE_UNAVAILABLE: the tenant EventSource authority could not be disabled",
			"WorkflowEventSourceGateUnavailableError",
		);
	}
	apply(nativeDefineProperty, NativeObject, [globalThis, "EventSource", {
		value: BlockedWorkflowEventSource,
		writable: false,
		configurable: false,
		enumerable: eventSourceDescriptor ? eventSourceDescriptor.enumerable : true,
	}]);
	const prototypeEventSourceDescriptor = apply(nativeGetOwnPropertyDescriptor, NativeObject, [nativeGlobalPrototype, "EventSource"]);
	if (prototypeEventSourceDescriptor && prototypeEventSourceDescriptor.configurable === false && prototypeEventSourceDescriptor.writable !== true && prototypeEventSourceDescriptor.value !== BlockedWorkflowEventSource) {
		throw new NonRetryableError(
			"WORKFLOW_EVENT_SOURCE_GATE_UNAVAILABLE: the tenant prototype EventSource authority could not be disabled",
			"WorkflowEventSourceGateUnavailableError",
		);
	}
	apply(nativeDefineProperty, NativeObject, [nativeGlobalPrototype, "EventSource", {
		value: BlockedWorkflowEventSource,
		writable: false,
		configurable: false,
		enumerable: prototypeEventSourceDescriptor ? prototypeEventSourceDescriptor.enumerable : true,
	}]);
	const beaconDescriptor = apply(nativeGetOwnPropertyDescriptor, NativeObject, [nativeNavigatorPrototype, "sendBeacon"]);
	if (beaconDescriptor && beaconDescriptor.configurable === false && beaconDescriptor.writable !== true && beaconDescriptor.value !== blockedWorkflowBeacon) {
		throw new NonRetryableError(
			"WORKFLOW_BEACON_GATE_UNAVAILABLE: the tenant beacon authority could not be disabled",
			"WorkflowBeaconGateUnavailableError",
		);
	}
	apply(nativeDefineProperty, NativeObject, [nativeNavigatorPrototype, "sendBeacon", {
		value: blockedWorkflowBeacon,
		writable: false,
		configurable: false,
		enumerable: beaconDescriptor ? beaconDescriptor.enumerable : true,
	}]);
	apply(nativeDefineProperty, NativeObject, [NativeNavigator, "sendBeacon", {
		value: blockedWorkflowBeacon,
		writable: false,
		configurable: false,
		enumerable: true,
	}]);
	hardenWorkflowPrimordials();
}
`;
