import { describe, expect, it } from "vitest";
import { isCodedDomainError } from "@mas-chat/protocol";
import {
  ForegroundInteractionNotResumableError,
  geminiFailure,
  GeminiIdleTimeoutError,
  GeminiProtocolError,
  GeminiProviderError,
  GeminiRunError,
  geminiTaskFailure,
} from "./errors.js";

describe("safe Gemini diagnostics", () => {
  it("distinguishes request, read and accepted-task authentication errors without blaming the key", () => {
    const error = new GeminiProviderError({ code: "UNAUTHENTICATED", message: "secret from upstream" });
    expect(geminiFailure(error, "request")).toMatchObject({ category: "authentication", stage: "request", code: "UNAUTHENTICATED" });
    expect(geminiFailure(error, "stream").message).toContain("reading an existing task");
    const diagnostic = geminiTaskFailure({ status: "failed", errors: [{ code: "UNAUTHENTICATED", message: "secret from upstream" }] });
    expect(diagnostic).toMatchObject({ category: "authentication", stage: "task", code: "UNAUTHENTICATED", source: "remote_task", taskAccepted: true, credentialValidity: "unknown" });
    expect(diagnostic!.message).toContain("after it was accepted");
    expect(JSON.stringify(diagnostic)).not.toContain("secret from upstream");
    expect(geminiTaskFailure({ status: "completed" })).toBeUndefined();
  });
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

  it("normalizes lowercase Interactions SSE error aliases and SSE-framed HTTP bodies without leaking text", () => {
    for (const [wireCode, expectedCode, expectedCategory] of [
      ["invalid_request", "INVALID_ARGUMENT", "request"],
      ["internal_error", "INTERNAL", "provider"],
      ["too_many_requests", "RESOURCE_EXHAUSTED", "rate_limit"],
      ["unauthorized", "UNAUTHENTICATED", "authentication"],
      ["forbidden", "PERMISSION_DENIED", "permission"],
      ["not_found", "NOT_FOUND", "model_or_endpoint"],
    ] as const) {
      const diagnostic = geminiFailure(
        new GeminiProviderError({
          code: wireCode,
          message: "secret-upstream-detail",
        }),
        "stream",
      );
      expect(diagnostic).toMatchObject({
        code: expectedCode,
        category: expectedCategory,
        stage: "stream",
      });
      expect(JSON.stringify(diagnostic)).not.toContain("secret-upstream-detail");
    }

    const sseHttpError = Object.assign(new Error("400 API error"), {
      status: 400,
      body: 'event: error\ndata: {"error":{"message":"secret-body-detail","code":"invalid_request"},"event_type":"error"}\n\n',
    });
    const diagnostic = geminiFailure(sseHttpError, "request");
    expect(diagnostic).toMatchObject({
      status: 400,
      code: "INVALID_ARGUMENT",
      category: "request",
      stage: "request",
    });
    expect(JSON.stringify(diagnostic)).not.toContain("secret-body-detail");
  });

  it("traverses deep cause chains for socket/timeout codes and extracts schema fieldViolations without leaking secrets", () => {
    const deepSocketError = Object.assign(new Error("APIConnectionError: secret"), {
      cause: Object.assign(new Error("ConnectionError"), {
        cause: Object.assign(new TypeError("fetch failed"), {
          cause: { code: "UND_ERR_SOCKET", syscall: "read" },
        }),
      }),
    });
    expect(geminiFailure(deepSocketError, "request")).toMatchObject({
      category: "network",
      code: "UND_ERR_SOCKET",
      syscall: "read",
      message: "Gemini connection failed [request; UND_ERR_SOCKET, syscall=read]",
    });

    const deepTimeoutError = Object.assign(new Error("APIConnectionError"), {
      cause: Object.assign(new Error("Unable to make request"), {
        name: "RequestTimeoutError",
        cause: { code: "UND_ERR_HEADERS_TIMEOUT" },
      }),
    });
    expect(geminiFailure(deepTimeoutError, "request")).toMatchObject({
      category: "timeout",
      code: "UND_ERR_HEADERS_TIMEOUT",
      message:
        "Gemini connection timed out waiting for response [request; UND_ERR_HEADERS_TIMEOUT]",
    });

    const badRequestWithFields = Object.assign(new Error("400"), {
      status: 400,
      error: {
        code: 400,
        status: "INVALID_ARGUMENT",
        message: "echo-secret-key invalid schema",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.BadRequest",
            fieldViolations: [
              { field: "tools[0].parameters.required", description: "secret-desc" },
            ],
          },
        ],
      },
    });
    const fieldDiag = geminiFailure(badRequestWithFields, "request");
    expect(fieldDiag).toMatchObject({
      status: 400,
      code: "INVALID_ARGUMENT",
      invalidFields: ["tools[0].parameters.required"],
      message:
        "Gemini rejected the request parameters [request; HTTP 400, INVALID_ARGUMENT, fields=tools[0].parameters.required]",
    });
    expect(JSON.stringify(fieldDiag)).not.toContain("echo-secret-key");
    expect(JSON.stringify(fieldDiag)).not.toContain("secret-desc");
  });

  it("does not expose arbitrary values disguised as error codes", () => {
    const diagnostic = geminiFailure(
      { code: "UPPERCASESECRET", message: "other-secret" },
      "request",
    );
    expect(diagnostic.code).toBeUndefined();
    expect(JSON.stringify(diagnostic)).not.toContain("SECRET");
    const lowerDiagnostic = geminiFailure(
      { code: "secret_custom_code", message: "other-secret" },
      "stream",
    );
    expect(lowerDiagnostic.code).toBeUndefined();
    expect(JSON.stringify(lowerDiagnostic)).not.toContain("secret_custom_code");
  });

  it("implements CodedDomainError across non-retryable Gemini domain error classes", () => {
    const protocolErr = new GeminiProtocolError("Invalid step");
    expect(isCodedDomainError(protocolErr)).toBe(true);
    expect(protocolErr.code).toBe("gemini_protocol_error");
    expect(protocolErr.domainCategory).toBe("upstream_failure");

    const noTaskErr = new GeminiProtocolError(
      "Session has no resumable Gemini task",
      "no_resumable_task",
    );
    expect(isCodedDomainError(noTaskErr)).toBe(true);
    expect(noTaskErr.domainCategory).toBe("conflict");

    const fgErr = new ForegroundInteractionNotResumableError();
    expect(fgErr).toBeInstanceOf(GeminiProtocolError);
    expect(isCodedDomainError(fgErr)).toBe(true);
    expect(fgErr.code).toBe("foreground_not_resumable");
    expect(fgErr.domainCategory).toBe("conflict");

    const rateErr = new GeminiRunError(
      geminiFailure(Object.assign(new Error("429"), { status: 429 }), "request"),
    );
    expect(isCodedDomainError(rateErr)).toBe(true);
    expect(rateErr.code).toBe("gemini_rate_limited");
    expect(rateErr.domainCategory).toBe("rate_limited");

    const runErr = new GeminiRunError(
      geminiFailure(Object.assign(new Error("500"), { status: 500 }), "request"),
    );
    expect(isCodedDomainError(runErr)).toBe(true);
    expect(runErr.code).toBe("gemini_run_failed");
    expect(runErr.domainCategory).toBe("upstream_failure");
  });
});
