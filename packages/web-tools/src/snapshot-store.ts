import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename } from "node:fs/promises";
import path from "node:path";
import { isJsonObject } from "@mas-chat/protocol";
import type {
  CachedDocument,
  Document,
  Heading,
  Line,
  PageLink,
} from "./model.js";

async function atomicJson(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(value) + "\n");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, file);
}

function isHeading(value: unknown): value is Heading {
  return (
    isJsonObject(value) &&
    typeof value.level === "number" &&
    Number.isSafeInteger(value.level) &&
    value.level >= 1 &&
    value.level <= 6 &&
    typeof value.line === "number" &&
    Number.isSafeInteger(value.line) &&
    value.line >= 1 &&
    typeof value.text === "string"
  );
}

function isPageLink(value: unknown): value is PageLink {
  return (
    isJsonObject(value) &&
    typeof value.text === "string" &&
    typeof value.url === "string" &&
    (value.page === undefined || typeof value.page === "string") &&
    (value.line === undefined ||
      (typeof value.line === "number" &&
        Number.isSafeInteger(value.line) &&
        value.line >= 1))
  );
}

function isHeadingArray(value: unknown): value is Heading[] {
  return Array.isArray(value) && value.every(isHeading);
}

function isPageLinkArray(value: unknown): value is PageLink[] {
  return Array.isArray(value) && value.every(isPageLink);
}

function isLine(value: unknown): value is Line {
  return (
    isJsonObject(value) &&
    typeof value.text === "string" &&
    !("row" in value)
  );
}

function isLineArray(value: unknown): value is Line[] {
  return Array.isArray(value) && value.every(isLine);
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

/** Validate cached snapshot against the current schema; any mismatch is treated as a cache miss. */
function parseDocument(text: string, expectedId: string): Document | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (
    !isJsonObject(value) ||
    "version" in value ||
    "raw_base64" in value ||
    value.document_id !== expectedId ||
    (value.source !== "web" && value.source !== "baka_tsuki") ||
    ![
      "source_url",
      "final_url",
      "fetched_at",
      "content_type",
      "sha256",
      "title",
    ].every((key) => typeof value[key] === "string") ||
    typeof value.source_bytes !== "number" ||
    !isHeadingArray(value.headings) ||
    !isPageLinkArray(value.links) ||
    (value.notes !== undefined && !isStringArray(value.notes)) ||
    (value.source_meta !== undefined && !isJsonObject(value.source_meta)) ||
    !isLineArray(value.lines)
  ) {
    return undefined;
  }
  return value as unknown as Document;
}

export function toCachedDocument(document: Document): CachedDocument {
  const metaPage = document.source_meta?.page;
  const target =
    document.source === "baka_tsuki"
      ? typeof metaPage === "string"
        ? metaPage
        : document.title
      : document.source_url;
  return {
    document_id: document.document_id,
    source: document.source,
    target,
    source_url: document.source_url,
    final_url: document.final_url,
    title: document.title,
    lines: document.lines,
    headings: document.headings,
    links: document.links,
    ...(document.notes ? { notes: document.notes } : {}),
    ...(document.source_meta ? { source_meta: document.source_meta } : {}),
  };
}

export class SnapshotStore {
  readonly #directory: string;
  readonly #cache = new Map<string, CachedDocument>();

  constructor(directory: string) {
    this.#directory = directory;
  }

  #filePath(id: string): string {
    return path.join(this.#directory, `${id}.json`);
  }

  /** Try loading a cached document view by ID; missing, stale, or corrupt files return undefined. */
  async tryLoad(id: string): Promise<CachedDocument | undefined> {
    const cached = this.#cache.get(id);
    if (cached) return cached;
    let raw: string;
    try {
      raw = await readFile(this.#filePath(id), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const document = parseDocument(raw, id);
    if (!document) return undefined;
    const view = toCachedDocument(document);
    this.#cache.set(id, view);
    return view;
  }

  /** Atomically persist a document snapshot and return its cached view. */
  async save(document: Document): Promise<CachedDocument> {
    await mkdir(this.#directory, { recursive: true });
    await atomicJson(this.#filePath(document.document_id), document);
    const view = toCachedDocument(document);
    this.#cache.set(document.document_id, view);
    return view;
  }

  /** Write-through snapshot loader: reuse existing snapshot unless refresh is true. */
  async loadOrCreate(
    id: string,
    create: () => Promise<Document>,
    options: { refresh?: boolean } = {},
  ): Promise<CachedDocument> {
    if (!options.refresh) {
      const existing = await this.tryLoad(id);
      if (existing) return existing;
    }
    return this.save(await create());
  }
}
