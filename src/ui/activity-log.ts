export interface ActivityDetail {
  label: string;
  value: string;
  title?: string;
}

export interface ActivityEntry {
  at: number;
  label: string;
  title: string;
  details?: ActivityDetail[];
}

function element<K extends keyof HTMLElementTagNameMap>(
  name: K,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(name);
  if (text !== undefined) node.textContent = text;
  return node;
}

const timeFormat = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit", minute: "2-digit", second: "2-digit"
});

export function prependActivity(root: HTMLOListElement, entry: ActivityEntry): void {
  const item = element("li");
  item.dataset.activityLabel = entry.label.toLowerCase().replace(/\s+/g, "-");
  const time = element("time", timeFormat.format(entry.at));
  time.dateTime = new Date(entry.at).toISOString();

  const body = element("div");
  body.className = "activity-entry";
  const heading = element("div");
  heading.className = "activity-entry__heading";
  heading.append(element("span", entry.label), element("strong", entry.title));
  body.append(heading);

  if (entry.details && entry.details.length > 0) {
    const details = element("dl");
    for (const detail of entry.details) {
      const term = element("dt", detail.label);
      const value = element("dd", detail.value);
      if (detail.title !== undefined) value.title = detail.title;
      details.append(term, value);
    }
    body.append(details);
  }
  item.append(time, body);
  root.prepend(item);
  if (root.childElementCount > 100) root.lastElementChild!.remove();
}
