import { describe, expect, it } from "vitest";
import {
  geminiFailure,
  GeminiIdleTimeoutError,
  GeminiProtocolError,
} from "./errors.js";

describe("safe Gemini diagnostics", () => {
  it.each([
    [401, "UNAUTHENTICATED", "authentication"],
    [403, "PERMISSION_DENIED", "permission"],
    [429, "RESOURCE_EXHAUSTED", "rate_limit"],
    [404, "NOT_FOUND", "model_or_endpoint"],
    [400, "INVALID_ARGUMENT", "request"],
  ])(
    "classifies HTTP %s without retaining provider messages",
    (status, code, category) => {
      const error = Object.assign(
        new Error(
          JSON.stringify({
            error: {
              code: status,
              status: code,
              message:
                "echo-secret-key https://private.example/?key=echo-secret-key",
            },
          }),
        ),
        { status },
      );
      const diagnostic = geminiFailure(error, "request");
      expect(diagnostic).toMatchObject({
        status,
        code,
        category,
        stage: "request",
      });
      expect(diagnostic.message).toContain(`HTTP ${status}`);
      expect(JSON.stringify(diagnostic)).not.toContain("echo-secret-key");
      expect(JSON.stringify(diagnostic)).not.toContain("private.example");
    },
  );

  it("distinguishes connection, idle timeout, storage and protocol failures", () => {
    const error = Object.assign(new Error("contains-secret"), {
      cause: { code: "ECONNRESET" },
    });
    expect(geminiFailure(error, "stream")).toMatchObject({
      category: "network",
      code: "ECONNRESET",
      stage: "stream",
    });
    expect(
      geminiFailure(new GeminiIdleTimeoutError(500), "stream"),
    ).toMatchObject({ category: "timeout", stage: "stream" });
    expect(geminiFailure(error, "persist")).toMatchObject({
      category: "storage",
      stage: "persist",
    });
    expect(
      geminiFailure(new GeminiProtocolError("Invalid step index"), "stream"),
    ).toMatchObject({
      category: "protocol",
      message: "Invalid step index [stream]",
    });
    expect(JSON.stringify(geminiFailure(error, "stream"))).not.toContain(
      "contains-secret",
    );
  });

  it("does not expose arbitrary values disguised as error codes", () => {
    const diagnostic = geminiFailure(
      { code: "UPPERCASESECRET", message: "other-secret" },
      "request",
    );
    expect(diagnostic.code).toBeUndefined();
    expect(JSON.stringify(diagnostic)).not.toContain("SECRET");
  });
});
