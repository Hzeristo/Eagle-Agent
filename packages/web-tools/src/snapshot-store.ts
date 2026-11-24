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
import { WebToolError } from "./network.js";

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

function isLine(value: unknown): value is Line {
  return (
    isJsonObject(value) &&
    typeof value.text === "string" &&
    (value.row === undefined || typeof value.row === "string")
  );
}

function isLineArray(value: unknown): value is Line[] {
  return Array.isArray(value) && value.every(isLine);
}

/** Sole validation boundary for snapshots loaded from disk (supports v1 & v2). */
function parseDocument(text: string, expectedId: string): Document {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new WebToolError(
      "snapshot_invalid",
      "Saved document is not valid JSON",
    );
  }
  if (
    !isJsonObject(value) ||
    (value.version !== 1 && value.version !== 2) ||
    ![
      "source_url",
      "final_url",
      "fetched_at",
      "content_type",
      "sha256",
      "title",
      "raw_base64",
    ].every((key) => typeof value[key] === "string") ||
    typeof value.source_bytes !== "number" ||
    !isLineArray(value.lines)
  ) {
    throw new WebToolError("snapshot_invalid", "Saved document is invalid");
  }
  if (value.document_id !== expectedId) {
    throw new WebToolError(
      "snapshot_invalid",
      "Document ID does not match its snapshot",
    );
  }
  if (value.version === 2) {
    if (
      (value.source !== "web" && value.source !== "baka_tsuki") ||
      !Array.isArray(value.headings) ||
      !value.headings.every(isHeading) ||
      !Array.isArray(value.links) ||
      !value.links.every(isPageLink) ||
      (value.source_meta !== undefined && !isJsonObject(value.source_meta))
    ) {
      throw new WebToolError("snapshot_invalid", "Saved document is invalid");
    }
    return value as unknown as Document;
  }
  return {
    version: 2,
    source: "web",
    document_id: expectedId,
    source_url: value.source_url as string,
    final_url: value.final_url as string,
    fetched_at: value.fetched_at as string,
    content_type: value.content_type as string,
    source_bytes: value.source_bytes,
    sha256: value.sha256 as string,
    title: value.title as string,
    headings: [],
    links: [],
    raw_base64: value.raw_base64 as string,
    lines: value.lines.map((line) => ({
      text: line.text,
      ...(line.row ? { row: line.row } : {}),
    })),
  };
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

  /** Try loading a lightweight cached view by ID; raw_base64 never stays in heap. */
  async tryLoad(id: string): Promise<CachedDocument | undefined> {
    const cached = this.#cache.get(id);
    if (cached) return cached;
    try {
      const document = parseDocument(
        await readFile(this.#filePath(id), "utf8"),
        id,
      );
      const view = toCachedDocument(document);
      this.#cache.set(id, view);
      return view;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  /** Atomically persist a document snapshot and return its lightweight cached view. */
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
