/** Bound a whole operation, including body reads; late results cannot settle it. */
export function withDeadline<T>(
  action: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  message: string,
  parent?: AbortSignal | null
): Promise<T> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error("Operation deadline is invalid");
  const controller = new AbortController();
  let rejectDeadline!: (reason: Error) => void;
  const deadline = new Promise<never>((_resolve, reject) => { rejectDeadline = reject; });
  const cancel = () => {
    controller.abort();
    rejectDeadline(new Error(message));
  };
  const timer = setTimeout(cancel, timeoutMs);
  parent?.addEventListener("abort", cancel, { once: true });
  let operation: Promise<T>;
  try { operation = parent?.aborted ? Promise.reject(new Error(message)) : action(controller.signal); }
  catch (error) { operation = Promise.reject(error); }
  return Promise.race([operation, deadline]).finally(() => {
    clearTimeout(timer);
    parent?.removeEventListener("abort", cancel);
  });
}
