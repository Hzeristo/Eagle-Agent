import type { ToolIconKind } from "../process-format.js";

const SVG_NS = "http://www.w3.org/2000/svg";

export type IconName =
  | "chevron-right"
  | "chevron-left"
  | "chevron-down"
  | "arrow-up"
  | "arrow-down"
  | "plus"
  | "square-stop"
  | "copy"
  | "check"
  | "x"
  | "pencil"
  | "rotate-cw"
  | "git-branch"
  | "layers"
  | "archive"
  | "sparkles"
  | "search"
  | "list-tree"
  | "book-open"
  | "globe"
  | "terminal"
  | "cpu"
  | "bot"
  | "zap"
  | "corner-down-right"
  | "scale"
  | "panel-left"
  | "panel-right"
  | "clipboard-list"
  | "brain"
  | "coins"
  | "bell"
  | "file-text"
  | "alert-circle";

type SvgShapeSpec = readonly [string, Readonly<Record<string, string>>];

export interface MinimalDomElement {
  append(...nodes: unknown[]): void;
  className: string;
  dataset: Record<string, string | undefined>;
  setAttribute(name: string, value: string): void;
}

export interface MinimalDomDocument {
  createElement(tag: string): MinimalDomElement;
  createElementNS?(ns: string, tag: string): MinimalDomElement;
}

const ICON_NODES: Readonly<Record<IconName, readonly SvgShapeSpec[]>> = {
  "chevron-right": [["path", { d: "m9 18 6-6-6-6" }]],
  "chevron-left": [["path", { d: "m15 18-6-6 6-6" }]],
  "chevron-down": [["path", { d: "m6 9 6 6 6-6" }]],
  "arrow-up": [
    ["path", { d: "M12 19V5" }],
    ["path", { d: "m5 12 7-7 7 7" }],
  ],
  "arrow-down": [
    ["path", { d: "M12 5v14" }],
    ["path", { d: "m19 12-7 7-7-7" }],
  ],
  plus: [
    ["path", { d: "M12 5v14" }],
    ["path", { d: "M5 12h14" }],
  ],
  "square-stop": [
    [
      "rect",
      {
        x: "6.5",
        y: "6.5",
        width: "11",
        height: "11",
        rx: "2",
        fill: "currentColor",
        stroke: "none",
      },
    ],
  ],
  copy: [
    ["rect", { width: "13", height: "13", x: "9", y: "9", rx: "2", ry: "2" }],
    [
      "path",
      { d: "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" },
    ],
  ],
  check: [["path", { d: "M20 6 9 17l-5-5" }]],
  x: [
    ["path", { d: "M18 6 6 18" }],
    ["path", { d: "m6 6 12 12" }],
  ],
  pencil: [
    [
      "path",
      {
        d: "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z",
      },
    ],
    ["path", { d: "m15 5 4 4" }],
  ],
  "rotate-cw": [
    ["path", { d: "M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" }],
    ["path", { d: "M21 3v5h-5" }],
  ],
  "git-branch": [
    ["line", { x1: "6", x2: "6", y1: "3", y2: "15" }],
    ["circle", { cx: "18", cy: "6", r: "3" }],
    ["circle", { cx: "6", cy: "18", r: "3" }],
    ["path", { d: "M18 9a9 9 0 0 1-9 9" }],
  ],
  layers: [
    [
      "path",
      {
        d: "m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z",
      },
    ],
    ["path", { d: "m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65" }],
    ["path", { d: "m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65" }],
  ],
  archive: [
    ["rect", { width: "20", height: "5", x: "2", y: "3", rx: "1" }],
    ["path", { d: "M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" }],
    ["path", { d: "M10 12h4" }],
  ],
  sparkles: [
    [
      "path",
      {
        d: "M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z",
      },
    ],
    ["path", { d: "M20 3v4" }],
    ["path", { d: "M22 5h-4" }],
  ],
  search: [
    ["circle", { cx: "11", cy: "11", r: "7.5" }],
    ["path", { d: "m20 20-3.8-3.8" }],
  ],
  "list-tree": [
    ["path", { d: "M21 12h-8" }],
    ["path", { d: "M21 6H8" }],
    ["path", { d: "M21 18h-8" }],
    ["path", { d: "M3 6v4c0 1.1.9 2 2 2h3" }],
    ["path", { d: "M3 10v6c0 1.1.9 2 2 2h3" }],
  ],
  "book-open": [
    ["path", { d: "M12 7v14" }],
    [
      "path",
      {
        d: "M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z",
      },
    ],
  ],
  globe: [
    ["circle", { cx: "12", cy: "12", r: "9.5" }],
    ["path", { d: "M12 2.5a14.5 14.5 0 0 0 0 19 14.5 14.5 0 0 0 0-19" }],
    ["path", { d: "M2.5 12h19" }],
  ],
  terminal: [
    ["polyline", { points: "4 17 10 11 4 5" }],
    ["line", { x1: "12", x2: "20", y1: "19", y2: "19" }],
  ],
  cpu: [
    ["rect", { x: "4", y: "4", width: "16", height: "16", rx: "2" }],
    ["rect", { x: "9", y: "9", width: "6", height: "6", rx: "1" }],
    [
      "path",
      { d: "M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2" },
    ],
  ],
  bot: [
    ["path", { d: "M12 8V4H8" }],
    ["rect", { width: "16", height: "12", x: "4", y: "8", rx: "2" }],
    ["path", { d: "M2 14h2M20 14h2M15 13v2M9 13v2" }],
  ],
  zap: [
    [
      "polygon",
      {
        points: "13 2 3 14 12 14 11 22 21 10 12 10 13 2",
      },
    ],
  ],
  "corner-down-right": [
    ["polyline", { points: "15 10 20 15 15 20" }],
    ["path", { d: "M4 4v7a4 4 0 0 0 4 4h12" }],
  ],
  scale: [
    ["path", { d: "m16 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z" }],
    ["path", { d: "m2 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z" }],
    ["path", { d: "M7 21h10M12 3v18M3 7h2c2 0 5-1 7-2 2 1 5 2 7 2h2" }],
  ],
  "panel-left": [
    ["rect", { x: "3", y: "4", width: "18", height: "16", rx: "2.5" }],
    ["path", { d: "M9 4v16" }],
  ],
  "panel-right": [
    ["rect", { x: "3", y: "4", width: "18", height: "16", rx: "2.5" }],
    ["path", { d: "M15 4v16" }],
  ],
  "clipboard-list": [
    ["rect", { width: "8", height: "4", x: "8", y: "2", rx: "1", ry: "1" }],
    [
      "path",
      {
        d: "M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2",
      },
    ],
    ["path", { d: "M12 11h4M12 16h4M8 11h.01M8 16h.01" }],
  ],
  brain: [
    [
      "path",
      {
        d: "M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z",
      },
    ],
    [
      "path",
      {
        d: "M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z",
      },
    ],
    ["path", { d: "M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4" }],
  ],
  coins: [
    ["circle", { cx: "8", cy: "8", r: "6" }],
    ["path", { d: "M18.09 10.37A6 6 0 1 1 10.34 18" }],
    ["path", { d: "M7 6h1v4" }],
  ],
  bell: [
    ["path", { d: "M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" }],
    ["path", { d: "M10.3 21a1.94 1.94 0 0 0 3.4 0" }],
  ],
  "file-text": [
    [
      "path",
      { d: "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" },
    ],
    ["path", { d: "M14 2v4a2 2 0 0 0 2 2h4" }],
    ["path", { d: "M10 9H8M16 13H8M16 17H8" }],
  ],
  "alert-circle": [
    ["circle", { cx: "12", cy: "12", r: "9.5" }],
    ["line", { x1: "12", x2: "12", y1: "8", y2: "12.5" }],
    ["line", { x1: "12", x2: "12.01", y1: "16", y2: "16" }],
  ],
};

export function toolIconName(toolIconKind: ToolIconKind | string | undefined): IconName {
  switch (toolIconKind) {
    case "search":
      return "search";
    case "index":
      return "list-tree";
    case "book":
      return "book-open";
    case "globe":
      return "globe";
    case "code":
      return "terminal";
    case "tool":
      return "cpu";
    default:
      return "book-open";
  }
}

export function createIcon(
  name: IconName,
  className = "ui-icon",
  doc: Document | MinimalDomDocument = document,
): Element {
  const dom = doc as MinimalDomDocument;
  const shapes = ICON_NODES[name] ?? ICON_NODES["book-open"];
  if (typeof dom.createElementNS !== "function") {
    const fallback = dom.createElement("span");
    fallback.className = className;
    fallback.dataset.icon = name;
    fallback.setAttribute("aria-hidden", "true");
    return fallback as unknown as Element;
  }

  const svg = dom.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  if (className) svg.setAttribute("class", className);
  svg.dataset.icon = name;

  for (const [tag, attrs] of shapes) {
    const child = dom.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      child.setAttribute(k, v);
    }
    svg.append(child);
  }
  return svg as unknown as Element;
}
