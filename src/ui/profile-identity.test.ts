import { afterEach, describe, expect, it, vi } from "vitest";

import { renderProfileIdentity } from "./profile-identity.js";

// Public npub from the NIP-19 example; no key or bearer material is a fixture.
const NPUB = "npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6";
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

afterEach(() => document.body.replaceChildren());

describe("profile header npub", () => {
  it("renders a compact public value and copies the complete npub", async () => {
    const container = document.createElement("div");
    const copy = vi.fn(async () => undefined);
    renderProfileIdentity(container, NPUB, copy);
    const button = container.querySelector("button")!;
    expect(button.title).toBe(NPUB);
    expect(button.querySelector("code")?.textContent).toBe("npub180cvv07…wsyjh6w6");
    expect(button.getAttribute("aria-label")).toBe("Copy full profile npub");
    button.click();
    await flush();
    expect(copy).toHaveBeenCalledWith(NPUB);
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Copied");
    expect(button.disabled).toBe(false);
  });

  it("provides a selectable full public value when clipboard access fails", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    renderProfileIdentity(container, NPUB, async () => { throw new Error("denied"); });
    container.querySelector("button")!.click();
    await flush();
    const input = container.querySelector("input")!;
    expect(input.readOnly).toBe(true);
    expect(input.value).toBe(NPUB);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(NPUB.length);
    expect(document.activeElement).toBe(input);
    expect(container.querySelector("button")?.disabled).toBe(false);
  });

  it("removes the old public value when a profile becomes unavailable", () => {
    const container = document.createElement("div");
    renderProfileIdentity(container, NPUB);
    renderProfileIdentity(container, null);
    expect(container.querySelector("button")).toBeNull();
    expect(container.textContent).toBe("Profile npub unavailable");
  });

  it("rejects non-public encodings without displaying or copying them", () => {
    for (const input of ["nsec1-not-a-public-key", "note1-not-an-identity", "invalid"]) {
      const container = document.createElement("div");
      const copy = vi.fn();
      renderProfileIdentity(container, input, copy);
      expect(container.textContent).toBe("Profile npub unavailable");
      expect(container.querySelector("button")).toBeNull();
      expect(copy).not.toHaveBeenCalled();
    }
  });
});
