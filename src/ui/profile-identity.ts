import { nip19 } from "nostr-tools";

type CopyPublicValue = (value: string) => Promise<void>;

export function renderProfileIdentity(
  container: HTMLElement,
  npub: string | null,
  copy: CopyPublicValue = value => navigator.clipboard.writeText(value)
): void {
  container.replaceChildren();
  if (npub === null) {
    container.textContent = "Profile npub unavailable";
    return;
  }
  try {
    if (nip19.decode(npub).type !== "npub") throw new Error("not an npub");
  } catch {
    container.textContent = "Profile npub unavailable";
    return;
  }
  const button = document.createElement("button");
  button.type = "button";
  button.className = "profile-npub quiet";
  button.title = npub;
  button.setAttribute("aria-label", "Copy full profile npub");
  const value = document.createElement("code");
  value.textContent = `${npub.slice(0, 12)}…${npub.slice(-8)}`;
  const action = document.createElement("span");
  action.textContent = "Copy";
  button.append(value, action);
  const feedback = document.createElement("span");
  feedback.className = "profile-copy-feedback";
  feedback.setAttribute("role", "status");
  button.addEventListener("click", () => {
    if (button.disabled) return;
    button.disabled = true;
    feedback.textContent = "Copying…";
    void Promise.resolve().then(() => copy(npub)).then(() => {
      feedback.textContent = "Copied";
    }).catch(() => {
      feedback.textContent = "Select the full npub to copy it.";
      let fallback = container.querySelector<HTMLInputElement>("input");
      if (!fallback) {
        fallback = document.createElement("input");
        fallback.className = "profile-npub-fallback";
        fallback.readOnly = true;
        fallback.value = npub;
        fallback.setAttribute("aria-label", "Full profile npub");
        container.append(fallback);
      }
      fallback.focus();
      fallback.select();
    }).finally(() => { button.disabled = false; });
  });
  container.append(button, feedback);
}
