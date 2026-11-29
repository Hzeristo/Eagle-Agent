import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import * as Data from "effect/Data";
import {
  assertNever,
  exhaustiveTuple,
  type CodedDomainError,
  type DomainErrorCategory,
} from "@mas-chat/protocol";
import {
  acquirePidSafeFileLock,
  inspectDataDirectoryVersion,
  PidSafeFileLockError,
  type DataDirectoryFormatState,
} from "@mas-chat/storage";

export const DAEMON_LOCK_FILE = "daemon.lock";
export const DAEMON_META_FILE = "daemon.json";

export type DaemonLeaseErrorCode =
  | "daemon_already_running"
  | "legacy_v3_migration_required"
  | "unsupported_data_format";

export const DAEMON_LEASE_ERROR_CODES =
  exhaustiveTuple<DaemonLeaseErrorCode>()([
    "daemon_already_running",
    "legacy_v3_migration_required",
    "unsupported_data_format",
  ]);

function classifyDaemonLeaseError(
  code: DaemonLeaseErrorCode,
): DomainErrorCategory {
  switch (code) {
    case "daemon_already_running":
    case "legacy_v3_migration_required":
      return "conflict";
    case "unsupported_data_format":
      return "unprocessable";
    default:
      return assertNever(code);
  }
}

export class DaemonLeaseError
  extends Data.TaggedError("DaemonLeaseError")<{
    readonly cause?: unknown;
    readonly code: DaemonLeaseErrorCode;
    readonly domainCategory: DomainErrorCategory;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(
    code: DaemonLeaseErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super({
      code,
      domainCategory: classifyDaemonLeaseError(code),
      message,
      ...(options?.cause !== undefined ? { cause: options.cause } : {}),
    });
  }
}

export interface DaemonEndpointMetadata {
  readonly baseUrl: string;
  readonly dataDirectory: string;
  readonly host: string;
  readonly pid: number;
  readonly port: number;
  readonly startedAt: string;
  readonly token: string;
}

export interface DaemonLeaseHandle {
  readonly metaPath: string;
  publishEndpoint(
    endpoint: Omit<DaemonEndpointMetadata, "token">,
  ): Promise<DaemonEndpointMetadata>;
  release(): Promise<void>;
  readonly token: string;
  touch(): Promise<void>;
}

export async function acquireDaemonLease(options: {
  readonly dataDirectory: string;
  readonly tokenOverride?: string;
}): Promise<DaemonLeaseHandle> {
  const dataDir = path.resolve(options.dataDirectory);
  let formatState: DataDirectoryFormatState;
  try {
    formatState = await inspectDataDirectoryVersion(dataDir);
  } catch (error) {
    throw new DaemonLeaseError(
      "unsupported_data_format",
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  }
  if (formatState === 3) {
    throw new DaemonLeaseError(
      "legacy_v3_migration_required",
      `Data directory '${dataDir}' uses legacy Schema v3. Run 'mas-chat migrate' explicitly before starting the v4 daemon.`,
    );
  }

  await mkdir(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, DAEMON_LOCK_FILE);

  let fileLock;
  try {
    fileLock = await acquirePidSafeFileLock(lockPath);
  } catch (error) {
    if (error instanceof PidSafeFileLockError) {
      throw new DaemonLeaseError(
        "daemon_already_running",
        `Another mas-chat daemon instance already holds '${error.lockPath}'.`,
        { cause: error },
      );
    }
    throw error;
  }

  const token =
    options.tokenOverride?.trim() || randomBytes(32).toString("hex");
  const metaPath = path.join(dataDir, DAEMON_META_FILE);
  let released = false;

  return {
    token,
    metaPath,
    touch: () => fileLock.touch(),
    async publishEndpoint(endpoint) {
      const full: DaemonEndpointMetadata = {
        ...endpoint,
        token,
      };
      const tmpPath = `${metaPath}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
      await writeFile(tmpPath, `${JSON.stringify(full, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      if (process.platform !== "win32") {
        await chmod(tmpPath, 0o600).catch(() => undefined);
      }
      await rename(tmpPath, metaPath);
      return full;
    },
    async release() {
      if (released) return;
      released = true;
      await rm(metaPath, { force: true }).catch(() => undefined);
      await fileLock.release();
    },
  };
}
