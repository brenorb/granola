import type { OrderPublicationProgress, PublicOrderPublication } from "../api/order-api.js";

export function publicationFeedback(
  publication: Pick<OrderPublicationProgress, "status" | "receipts">,
  label = "Order"
): { title: string; message: string; acknowledgements: number } {
  const acknowledgements = publication.receipts.filter(receipt => receipt.ok).length;
  const acknowledged = publication.status !== "staged" && acknowledgements > 0;
  return {
    title: acknowledged ? `${label} published` : `${label} saved for retry`,
    message: acknowledged ? `${label} published with ${acknowledgements} relay acknowledgements`
      : `${label} saved locally; relay publication is pending. Retry from Pending relay publication.`,
    acknowledgements
  };
}

function element<K extends keyof HTMLElementTagNameMap>(
  name: K,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(name);
  if (text !== undefined) node.textContent = text;
  return node;
}

function shortId(value: string): string {
  return `${value.slice(0, 8)}…${value.slice(-8)}`;
}

export function renderPendingPublications(
  root: HTMLElement,
  publications: PublicOrderPublication[],
  retry: (orderId: string, button: HTMLButtonElement) => void,
  relayCount = 3
): void {
  root.replaceChildren();
  root.hidden = publications.length === 0;
  if (publications.length === 0) return;

  root.append(element("h3", "Pending relay publication"));
  const list = element("ul");
  for (const publication of publications) {
    const acknowledgements = publication.receipts.filter((receipt) => receipt.ok).length;
    const item = element("li");
    const description = element(
      "span",
      `${shortId(publication.orderId)} · ${acknowledgements}/${relayCount} relay acknowledgements` +
      (acknowledgements > 0 ? " · sufficient" : "")
    );
    const button = element("button", "Retry same signed projection");
    button.type = "button";
    button.addEventListener("click", () => retry(publication.orderId, button));
    item.append(description, button);
    list.append(item);
  }
  root.append(list);
}
