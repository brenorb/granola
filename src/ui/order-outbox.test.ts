import { describe, expect, it, vi } from "vitest";

import type { PublicOrderPublication } from "../api/order-api.js";
import { publicationFeedback, renderPendingPublications } from "./order-outbox.js";

const pending: PublicOrderPublication = {
  orderId: "11111111-1111-4111-8111-111111111111",
  makerPubkey: "a".repeat(64),
  projectionId: "c".repeat(64),
  revision: "0",
  receipts: [
    { relay: "wss://one.example", ok: true, message: "stored" },
    { relay: "wss://two.example", ok: false, message: "blocked" }
  ]
};

describe("pending order publications", () => {
  it.each(["staged", "acknowledged", "committed"] as const)("requires ACK evidence before labeling %s as published", status => {
    const noAck = publicationFeedback({ status, receipts: [{ relay: "wss://one.example", ok: false, message: "offline" }] });
    expect(noAck.title).toBe("Order saved for retry");
    expect(noAck.message).toContain("publication is pending");
    expect(noAck.message).not.toContain("published");
    const withAck = publicationFeedback({ status, receipts: pending.receipts }, "Cancellation");
    expect(withAck.title).toBe(status === "staged" ? "Cancellation saved for retry" : "Cancellation published");
    if (status !== "staged") expect(withAck.message).toBe("Cancellation published with 1 relay acknowledgements");
  });

  it("renders an actionable, secret-free retry without hiding partial success", () => {
    const root = document.createElement("section");
    const retry = vi.fn();

    renderPendingPublications(root, [pending], retry);

    expect(root.hidden).toBe(false);
    expect(root.textContent).toContain("1/3 relay acknowledgements · sufficient");
    expect(root.textContent).toContain("11111111…11111111");
    expect(root.textContent).not.toContain(pending.makerPubkey);
    root.querySelector("button")?.click();
    expect(retry).toHaveBeenCalledWith(pending.orderId, expect.any(HTMLButtonElement));
  });

  it("hides the outbox when no retry is pending", () => {
    const root = document.createElement("section");
    renderPendingPublications(root, [], () => undefined);
    expect(root.hidden).toBe(true);
    expect(root.textContent).toBe("");
  });
});
