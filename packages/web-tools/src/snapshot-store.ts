import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename } from "node:fs/promises";
import path from "node:path";
import { isJsonObject } from "@mas-chat/protocol";
import type { CachedDocument, Document } from "./extract.js";
import { WebToolError } from "./network.js";

export type SnapshotReader = (id: string) => Promise<CachedDocument>;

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

/** Sole validation boundary for snapshots loaded from disk. */
function parseDocument(text: string, expectedId: string): Document {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new WebToolError("snapshot_invalid", "Saved document is not valid JSON");
  }
  if (
    !isJsonObject(value) ||
    value.version !== 1 ||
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
    !Array.isArray(value.lines) ||
    !value.lines.every(
      (line) =>
        isJsonObject(line) &&
        typeof line.text === "string" &&
        (line.row === undefined || typeof line.row === "string") &&
        (line.table === undefined || Number.isSafeInteger(line.table)),
    )
  ) {
    throw new WebToolError("snapshot_invalid", "Saved document is invalid");
  }
  if (value.document_id !== expectedId) {
    throw new WebToolError(
      "snapshot_invalid",
      "Document ID does not match its snapshot",
    );
  }
  return value as unknown as Document;
}

function toCached(document: Document): CachedDocument {
  return { document_id: document.document_id, lines: document.lines };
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

  /** Load lightweight lines-only view; raw_base64 stays on disk, never pinned in heap. */
  async load(id: string): Promise<CachedDocument> {
    let cached = this.#cache.get(id);
    if (!cached) {
      const document = parseDocument(
        await readFile(this.#filePath(id), "utf8"),
        id,
      );
      cached = toCached(document);
      this.#cache.set(id, cached);
    }
    return cached;
  }

  /** Reuse an existing durable snapshot for idempotent fetch retries, or persist a new one. */
  async loadOrSave(
    id: string,
    create: () => Promise<Document>,
  ): Promise<Document> {
    await mkdir(this.#directory, { recursive: true });
    try {
      const existing = parseDocument(
        await readFile(this.#filePath(id), "utf8"),
        id,
      );
      this.#cache.set(id, toCached(existing));
      return existing;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const document = await create();
    await atomicJson(this.#filePath(document.document_id), document);
    this.#cache.set(document.document_id, toCached(document));
    return document;
  }
}
