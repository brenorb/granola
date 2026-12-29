import { expect, it } from "vitest";
import { prependActivity } from "./activity-log.js";

it("prepends activity without rebuilding the previous 99 entries", () => {
  const root = document.createElement("ol");
  const add = (at: number) => prependActivity(root, { at, label: "Protocol", title: String(at) });
  add(1);
  const first = root.firstElementChild;
  for (let i = 2; i <= 100; i++) add(i);
  expect(root.lastElementChild).toBe(first);
  add(101);
  expect(root.childElementCount).toBe(100);
  expect(root.firstElementChild?.querySelector("strong")?.textContent).toBe("101");
  expect(root.lastElementChild?.querySelector("strong")?.textContent).toBe("2");
});
