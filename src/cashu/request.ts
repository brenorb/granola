import { HttpResponseError, JSONInt, MintOperationError, NetworkError, RateLimitError,
  type RequestFn } from "@cashu/cashu-ts";
import { withDeadline } from "../core/deadline.js";
import { HTTP_LIMITS, checkJsonWork, readBoundedResponseText, withHttpSlot } from "../core/http-budget.js";
import { ResourceLimitError, boundedJsonBytes } from "../core/resource-limits.js";

export const MINT_REQUEST_TIMEOUT_MS = 10_000;

/** SDK-compatible HTTP boundary. Retry belongs to the durable operation journal. */
export const boundedMintRequest: RequestFn = async <T>(options: Parameters<RequestFn>[0]): Promise<T> => {
  return withHttpSlot(() => withDeadline(async signal => {
    let response: Response;
    if (options.requestBody !== undefined) boundedJsonBytes(options.requestBody, HTTP_LIMITS.mintBytes);
    const body = options.requestBody === undefined ? undefined : JSONInt.stringify(options.requestBody);
    try {
      response = await fetch(options.endpoint, {
        method: options.method ?? (options.requestBody === undefined ? "GET" : "POST"),
        headers: { Accept: "application/json", "Content-Type": "application/json", ...options.headers },
        ...(body === undefined ? {} : { body }),
        credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", redirect: "error", signal
      });
    } catch { throw new NetworkError("Mint connection failed"); }
    const retryHeader = response.headers?.get("Retry-After");
    const retryAfterMs = retryHeader === null || retryHeader === undefined ? undefined
      : /^\d+(\.\d+)?$/.test(retryHeader) ? Number(retryHeader) * 1000
      : Math.max(0, Date.parse(retryHeader) - Date.now());
    if (options.onResponseMeta && response.headers) {
      try { options.onResponseMeta({ endpoint: options.endpoint, status: response.status,
        headers: response.headers,
        ...(retryAfterMs !== undefined && Number.isFinite(retryAfterMs) ? { retryAfterMs } : {}) }); }
      catch { /* Metadata callbacks cannot change financial request results. */ }
    }
    let value: unknown;
    try {
      const text = await readBoundedResponseText(response, HTTP_LIMITS.mintBytes, signal);
      checkJsonWork(text);
      value = JSONInt.parse(text);
      boundedJsonBytes(value, HTTP_LIMITS.mintBytes);
    } catch (error) {
      if (error instanceof ResourceLimitError) throw error;
      throw new HttpResponseError("Mint returned an invalid response", response.status);
    }
    if (!response.ok) {
      if (response.status === 429) throw new RateLimitError("Mint rate limit reached",
        retryAfterMs !== undefined && Number.isFinite(retryAfterMs) ? retryAfterMs : undefined);
      if (response.status === 400 && value && typeof value === "object" && "code" in value &&
        typeof value.code === "number") throw new MintOperationError(value.code, "Mint rejected the request");
      throw new HttpResponseError("Mint request failed", response.status);
    }
    return value as T;
  }, Math.min(options.requestTimeout ?? MINT_REQUEST_TIMEOUT_MS, MINT_REQUEST_TIMEOUT_MS),
  "Mint request timed out", options.signal));
};
