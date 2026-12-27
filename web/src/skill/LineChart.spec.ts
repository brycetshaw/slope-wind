import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { LineChart, type Line } from "./LineChart";

const chart = (lines: Line[]) => renderToStaticMarkup(createElement(LineChart, { lines, unit: "km/h", span: "days" }));

it("draws an empty chart without any data, and dates the days when there is some", () => {
  expect(chart([])).toContain("<svg");
  const noon = Date.parse("2026-12-20T19:00:00Z");
  const pts: Line["pts"] = [[noon, 5], [noon + 86400e3, 7]];
  expect(chart([{ key: "a", label: "A", color: "#fff", pts }])).toContain("Dec 21");
});
