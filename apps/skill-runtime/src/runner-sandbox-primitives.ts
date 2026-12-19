export const SENSITIVE_WORKFLOW_ERROR_FACTORY_SOURCE = `function createSensitiveWorkflowError(error) {
  const message = "WORKFLOW_SENSITIVE_ERROR_REDACTED: sensitive workflow step failed";
  const nonRetryable = error instanceof NonRetryableError;
  const sanitized = nonRetryable
    ? new NonRetryableError(message)
    : createWorkflowError(message);
  if (!nonRetryable) {
    apply(nativeDefineProperty, NativeObject, [sanitized, "name", {
      value: "SensitiveWorkflowStepError",
      configurable: true,
    }]);
  }
  apply(nativeDefineProperty, NativeObject, [sanitized, "code", {
    value: "WORKFLOW_SENSITIVE_ERROR_REDACTED",
    configurable: true,
  }]);
  return sanitized;
}`;

export const WORKFLOW_SANDBOX_PRIMITIVES_SOURCE = `// Capture authority-sensitive intrinsics before tenant module evaluation. The
// tenant may mutate globals in its module body, but every platform operation
// continues through these pristine references.
const NativePromise = Promise;
const NativeArray = Array;
const NativeObject = Object;
const NativeReflect = Reflect;
const NativeJson = JSON;
const NativeFunction = Function;
const NativeRegExp = RegExp;
const NativeError = Error;
const NativeTypeError = TypeError;
const NativeSymbol = Symbol;
const NativeHeaders = Headers;
const NativeRequest = Request;
const NativeURL = URL;
const NativeResponse = Response;
const NativeReadableStream = ReadableStream;
const NativeReadableStreamDefaultReader = ReadableStreamDefaultReader;
const NativeWebSocket = globalThis.WebSocket;
const NativeWebSocketPair = globalThis.WebSocketPair;
const NativeEventSource = globalThis.EventSource;
const NativeNavigator = globalThis.navigator;
const NativeSet = Set;
const NativeMap = Map;
const NativeProxy = Proxy;
const NativeDate = Date;
const NativeTextEncoder = TextEncoder;
const NativeString = String;
const NativeBoolean = Boolean;
const NativeNumber = Number;
const NativeUint8Array = Uint8Array;
const nativeApply = Reflect.apply;
const nativeOwnKeys = Reflect.ownKeys;
const nativeBind = Function.prototype.bind;
const nativePromiseResolve = NativePromise.resolve;
const nativePromiseReject = NativePromise.reject;
const nativePromiseAll = NativePromise.all;
const nativePromiseAllSettled = NativePromise.allSettled;
const nativePromiseRace = NativePromise.race;
const nativePromiseThen = NativePromise.prototype.then;
const nativePromiseFinally = NativePromise.prototype.finally;
const nativeSetAdd = NativeSet.prototype.add;
const nativeSetDelete = NativeSet.prototype.delete;
const nativeSetHas = NativeSet.prototype.has;
const nativeSetValues = NativeSet.prototype.values;
const nativeSetSize = Object.getOwnPropertyDescriptor(NativeSet.prototype, "size").get;
const nativeMapGet = NativeMap.prototype.get;
const nativeMapSet = NativeMap.prototype.set;
const nativeArrayFrom = Array.from;
const nativeArrayPush = Array.prototype.push;
const nativeArrayJoin = Array.prototype.join;
const nativeObjectFreeze = Object.freeze;
const nativeObjectKeys = Object.keys;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const nativeGetPrototypeOf = Object.getPrototypeOf;
const nativeDefineProperty = Object.defineProperty;
const nativeJsonParse = JSON.parse;
const nativeJsonStringify = JSON.stringify;
const nativeStringPadStart = String.prototype.padStart;
const nativeStringSlice = String.prototype.slice;
const nativeNumberToString = Number.prototype.toString;
const nativeRegExpExec = RegExp.prototype.exec;
const nativeEncodeURIComponent = encodeURIComponent;
const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);
const nativeStructuredClone = globalThis.structuredClone.bind(globalThis);
const nativeDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
const nativeDateNow = NativeDate.now;
const nativeDateToISOString = NativeDate.prototype.toISOString;
const nativeTextEncode = NativeTextEncoder.prototype.encode;
const nativeHeadersGet = NativeHeaders.prototype.get;
const nativeHeadersHas = NativeHeaders.prototype.has;
const nativeWebSocketClose = NativeWebSocket && NativeWebSocket.prototype.close;
const nativeReadableStreamGetReader = NativeReadableStream.prototype.getReader;
const nativeReadableStreamCancel = NativeReadableStream.prototype.cancel;
const nativeReaderRead = NativeReadableStreamDefaultReader.prototype.read;
const nativeReaderCancel = NativeReadableStreamDefaultReader.prototype.cancel;
const nativeReaderReleaseLock =
  NativeReadableStreamDefaultReader.prototype.releaseLock;
const nativeUint8ArraySet = NativeUint8Array.prototype.set;
const nativeNavigatorPrototype = apply(
  nativeGetPrototypeOf,
  NativeObject,
  [NativeNavigator],
);
const nativeGlobalPrototype = apply(
  nativeGetPrototypeOf,
  NativeObject,
  [globalThis],
);
const nativeConsoleWarn = console.warn.bind(console);
const nativeConsoleError = console.error.bind(console);
const nativeDisposeSymbol = NativeSymbol.dispose;

function apply(fn, receiver, args) {
  return nativeApply(fn, receiver, args);
}

export function resolveWorkflowPromise(value) {
  return apply(nativePromiseResolve, NativePromise, [value]);
}

export function rejectWorkflowPromise(error) {
  return apply(nativePromiseReject, NativePromise, [error]);
}

export function thenWorkflowPromise(promise, onFulfilled, onRejected) {
  return apply(nativePromiseThen, promise, [onFulfilled, onRejected]);
}

export function finallyWorkflowPromise(promise, onFinally) {
  return apply(nativePromiseFinally, promise, [onFinally]);
}

export function allWorkflowPromises(values) {
  return apply(nativePromiseAll, NativePromise, [values]);
}

function allSettledWorkflowPromises(values) {
  return apply(nativePromiseAllSettled, NativePromise, [values]);
}

export function raceWorkflowPromises(values) {
  return apply(nativePromiseRace, NativePromise, [values]);
}

export function createWorkflowPromise(executor) {
  return new NativePromise(executor);
}

export function createWorkflowError(message) {
  return new NativeError(message);
}

export function createWorkflowTypeError(message) {
  return new NativeTypeError(message);
}

${SENSITIVE_WORKFLOW_ERROR_FACTORY_SOURCE}
export { createSensitiveWorkflowError };

export function warnWorkflow(...args) {
  return nativeConsoleWarn(...args);
}

export function errorWorkflow(...args) {
  return nativeConsoleError(...args);
}

export function createWorkflowOperationSet() {
  return new NativeSet();
}

export function createWorkflowMap() {
  return new NativeMap();
}

export function getWorkflowMapValue(map, key) {
  return apply(nativeMapGet, map, [key]);
}

export function setWorkflowMapValue(map, key, value) {
  apply(nativeMapSet, map, [key, value]);
}

export function createWorkflowProxy(target, handler) {
  return new NativeProxy(target, handler);
}

export function workflowOwnKeys(value) {
  return apply(nativeOwnKeys, NativeReflect, [value]);
}

export function bindWorkflowFunction(fn, receiver) {
  return apply(nativeBind, fn, [receiver]);
}

export function callWorkflowFunction(fn, receiver, args) {
  return apply(fn, receiver, args);
}

export function getWorkflowDispose(value) {
  return value && (nativeDisposeSymbol ? value[nativeDisposeSymbol] : undefined);
}

export function workflowString(value) {
  return apply(NativeString, undefined, [value]);
}

export function workflowBoolean(value) {
  return apply(NativeBoolean, undefined, [value]);
}

export function workflowNumber(value) {
  return apply(NativeNumber, undefined, [value]);
}

export function pushWorkflowArray(array, value) {
  return apply(nativeArrayPush, array, [value]);
}

export function joinWorkflowArray(array, separator) {
  return apply(nativeArrayJoin, array, [separator]);
}

export function workflowObjectKeys(value) {
  return apply(nativeObjectKeys, NativeObject, [value]);
}

export function stringifyWorkflowJson(value, replacer) {
  return apply(nativeJsonStringify, NativeJson, [value, replacer]);
}

export function parseWorkflowJson(value) {
  return apply(nativeJsonParse, NativeJson, [value]);
}

export function matchWorkflowString(value, expression) {
  return apply(nativeRegExpExec, expression, [value]);
}

export function sliceWorkflowString(value, start, end) {
  return apply(nativeStringSlice, value, [start, end]);
}

export function testWorkflowRegex(expression, value) {
  return apply(nativeRegExpExec, expression, [value]) !== null;
}

export function encodeWorkflowPathSegment(value) {
  const encoded = apply(nativeEncodeURIComponent, undefined, [workflowString(value)]);
  const parts = [];
  for (let index = 0; index < encoded.length; index++) {
    pushWorkflowArray(parts, encoded[index] === "." ? "%2E" : encoded[index]);
  }
	const encodedPayload = joinWorkflowArray(parts, "");
  const safe = "x:" + encodedPayload;
  if (encodedPayload.length === 0 || safe.length > 160) {
    throw createWorkflowTypeError(
      "WORKFLOW_ARTIFACT_SEGMENT_INVALID: encoded workflow names must be between 1 and 160 bytes",
    );
  }
  return safe;
}

function deepFreezeWorkflowValue(value, seen) {
  if (value == null || (typeof value !== "object" && typeof value !== "function")) return value;
  if (apply(nativeSetHas, seen, [value])) return value;
  apply(nativeSetAdd, seen, [value]);
  const keys = workflowOwnKeys(value);
  for (let index = 0; index < keys.length; index++) {
    deepFreezeWorkflowValue(value[keys[index]], seen);
  }
  return apply(nativeObjectFreeze, NativeObject, [value]);
}

export function freezeWorkflowValue(value) {
  return deepFreezeWorkflowValue(nativeStructuredClone(value), new NativeSet());
}

export function workflowIsoNow() {
  return apply(nativeDateToISOString, new NativeDate(), []);
}

export function workflowNowMs() {
  return apply(nativeDateNow, NativeDate, []);
}

export function digestWorkflowText(value) {
  const bytes = apply(nativeTextEncode, new NativeTextEncoder(), [value]);
  return nativeDigest("SHA-256", bytes);
}

export function frameWorkflowIdentity(parts) {
  const framed = [];
  for (let index = 0; index < parts.length; index++) {
    const value = workflowString(parts[index]);
    pushWorkflowArray(framed, value.length + ":" + value);
  }
  return joinWorkflowArray(framed, "|");
}

export async function digestWorkflowHex(value) {
  const digest = await digestWorkflowText(value);
  const bytes = new NativeUint8Array(digest);
  const parts = [];
  for (let index = 0; index < bytes.length; index++) {
    const hex = apply(nativeNumberToString, bytes[index], [16]);
    pushWorkflowArray(parts, apply(nativeStringPadStart, hex, [2, "0"]));
  }
  return joinWorkflowArray(parts, "");
}

export function workflowTimestampValue(value) {
  return value instanceof NativeDate
    ? apply(nativeDateToISOString, value, [])
    : value;
}

export function withWorkflowTimeout(promise, label, timeoutMs) {
  if (!label) return promise;
  let timer;
  const timeout = createWorkflowPromise((_, reject) => {
    timer = nativeSetTimeout(() => {
      reject(createWorkflowError("BRIDGE_CALL_TIMEOUT: " + label + " did not settle within " + timeoutMs + "ms"));
    }, timeoutMs);
  });
  return finallyWorkflowPromise(
    raceWorkflowPromises([promise, timeout]),
    () => nativeClearTimeout(timer),
  );
}

function operationThenable(active, record) {
  const wrapChild = (child) => trackWorkflowOperation(active, child);
  const thenable = {
    then(onFulfilled, onRejected) {
      record.observed = true;
      return wrapChild(thenWorkflowPromise(record.promise, onFulfilled, onRejected));
    },
    catch(onRejected) {
      record.observed = true;
      return wrapChild(thenWorkflowPromise(record.promise, undefined, onRejected));
    },
    finally(onFinally) {
      record.observed = true;
      return wrapChild(finallyWorkflowPromise(record.promise, onFinally));
    },
  };
  return apply(nativeObjectFreeze, NativeObject, [thenable]);
}

export function trackWorkflowOperation(active, operation) {
  const pending = resolveWorkflowPromise(operation);
  const record = { promise: pending, observed: false };
  apply(nativeSetAdd, active.pendingOperations, [record]);
  // Attach a rejection observer immediately so a quickly rejected floated
  // operation remains evidence for drain instead of becoming an unhandled
  // promise before the callback closes.
  thenWorkflowPromise(pending, () => undefined, () => undefined);
  return operationThenable(active, record);
}

export async function drainWorkflowOperations(active) {
  let unobservedFailure;
  while (apply(nativeSetSize, active.pendingOperations, []) > 0) {
    const iterator = apply(nativeSetValues, active.pendingOperations, []);
    const records = apply(nativeArrayFrom, NativeArray, [iterator]);
    const promises = [];
    for (let index = 0; index < records.length; index++) {
      apply(nativeArrayPush, promises, [records[index].promise]);
    }
    const outcomes = await allSettledWorkflowPromises(
      promises,
    );
    for (let index = 0; index < records.length; index++) {
      const record = records[index];
      apply(nativeSetDelete, active.pendingOperations, [record]);
      const outcome = outcomes[index];
      if (!record.observed && outcome && outcome.status === "rejected" && unobservedFailure === undefined) {
        unobservedFailure = outcome.reason;
      }
    }
  }
  if (unobservedFailure !== undefined) throw unobservedFailure;
}

export function createWorkflowOperation(callback) {
  return thenWorkflowPromise(resolveWorkflowPromise(undefined), callback);
}

`;
