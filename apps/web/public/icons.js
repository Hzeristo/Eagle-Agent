const SVG_NS = "http://www.w3.org/2000/svg";

/**
 * Unified 24x24 Lucide-grid stroke icons (stroke-width 1.75, round caps/joins).
 */
const ICON_NODES = {
  "panel-left": [
    ["rect", { x: "3", y: "4", width: "18", height: "16", rx: "2.5" }],
    ["path", { d: "M9 4v16" }],
  ],
  sun: [
    ["circle", { cx: "12", cy: "12", r: "4" }],
    [
      "path",
      {
        d: "M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41",
      },
    ],
  ],
  moon: [["path", { d: "M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" }]],
  plus: [["path", { d: "M12 5v14M5 12h14" }]],
  "square-pen": [
    [
      "path",
      { d: "M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" },
    ],
    [
      "path",
      {
        d: "M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z",
      },
    ],
  ],
  "chevron-right": [["path", { d: "m9 18 6-6-6-6" }]],
  "chevron-left": [["path", { d: "m15 18-6-6 6-6" }]],
  "chevron-down": [["path", { d: "m6 9 6 6 6-6" }]],
  "arrow-down": [
    ["path", { d: "M12 5v14" }],
    ["path", { d: "m19 12-7 7-7-7" }],
  ],
  "arrow-up": [
    ["path", { d: "M12 19V5" }],
    ["path", { d: "m5 12 7-7 7 7" }],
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
  "alert-circle": [
    ["circle", { cx: "12", cy: "12", r: "9.5" }],
    ["line", { x1: "12", x2: "12", y1: "8", y2: "12.5" }],
    ["line", { x1: "12", x2: "12.01", y1: "16", y2: "16" }],
  ],
  wrench: [
    [
      "path",
      {
        d: "M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z",
      },
    ],
  ],
};

export function toolIconName(toolIconKind) {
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
    default:
      return "book-open";
  }
}

export function createIcon(name, className = "ui-icon", doc = document) {
  const shapes = ICON_NODES[name] ?? ICON_NODES["book-open"];
  if (typeof doc.createElementNS !== "function") {
    const fallback = doc.createElement("span");
    fallback.className = className;
    fallback.dataset.icon = name;
    fallback.setAttribute("aria-hidden", "true");
    return fallback;
  }

  const svg = doc.createElementNS(SVG_NS, "svg");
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
    const child = doc.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      child.setAttribute(k, v);
    }
    svg.append(child);
  }
  return svg;
}
