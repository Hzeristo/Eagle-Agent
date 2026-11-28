import {
  ConfigError,
  parseLoopbackHost,
  parseLoopbackPort,
  type ConfigCliOverrides,
} from "@mas-chat/config";

/**
 * Fail-closed CLI flag parser for `mas-chat-daemon` (`--data-dir`, `--host`, `--port`).
 * Precedence: `CLI overrides > .env > process.env > defaults`.
 */
export function parseDaemonCliArgs(
  rawArgs: readonly string[],
): ConfigCliOverrides {
  let dataDir: string | undefined;
  let daemonHost: string | undefined;
  let daemonPort: number | undefined;

  const takeValue = (
    flag: string,
    inline: string | undefined,
    next: string | undefined,
  ): { consumedNext: boolean; value: string } => {
    if (inline !== undefined) {
      const trimmed = inline.trim();
      if (!trimmed) {
        throw new ConfigError(`${flag} requires a non-empty value`);
      }
      return { value: trimmed, consumedNext: false };
    }
    if (next === undefined || next.startsWith("-")) {
      throw new ConfigError(`${flag} requires a value`);
    }
    const trimmed = next.trim();
    if (!trimmed) {
      throw new ConfigError(`${flag} requires a non-empty value`);
    }
    return { value: trimmed, consumedNext: true };
  };

  for (let i = 0; i < rawArgs.length; i += 1) {
    const token = rawArgs[i]!;
    if (!token.startsWith("--")) {
      throw new ConfigError(`Unexpected daemon CLI argument '${token}'`);
    }
    const eqIdx = token.indexOf("=");
    const flag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
    const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;
    const nextVal = rawArgs[i + 1];

    switch (flag) {
      case "--data-dir": {
        if (dataDir !== undefined) {
          throw new ConfigError("Duplicate daemon CLI flag '--data-dir'");
        }
        const { value, consumedNext } = takeValue(flag, inlineVal, nextVal);
        dataDir = value;
        if (consumedNext) i += 1;
        break;
      }
      case "--host": {
        if (daemonHost !== undefined) {
          throw new ConfigError("Duplicate daemon CLI flag '--host'");
        }
        const { value, consumedNext } = takeValue(flag, inlineVal, nextVal);
        daemonHost = parseLoopbackHost(value, "--host", "127.0.0.1");
        if (consumedNext) i += 1;
        break;
      }
      case "--port": {
        if (daemonPort !== undefined) {
          throw new ConfigError("Duplicate daemon CLI flag '--port'");
        }
        const { value, consumedNext } = takeValue(flag, inlineVal, nextVal);
        daemonPort = parseLoopbackPort(value, "--port", 0);
        if (consumedNext) i += 1;
        break;
      }
      default:
        throw new ConfigError(`Unknown daemon CLI flag '${flag}'`);
    }
  }

  return {
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(daemonHost !== undefined ? { daemonHost } : {}),
    ...(daemonPort !== undefined ? { daemonPort } : {}),
  };
}
