/** Metadata safe for logs: never include provider bodies, SQL details, request data, or messages. */
export function safeErrorMetadata(error: unknown): Record<string, string | number> {
  const value = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const result: Record<string, string | number> = {
    errorName: typeof value.name === "string" ? value.name.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64) || "Error" : "unknown"
  };
  if (typeof value.statusCode === "number" && Number.isInteger(value.statusCode) && value.statusCode >= 100 && value.statusCode <= 599) {
    result.errorStatus = value.statusCode;
  }
  if (typeof value.code === "string" || typeof value.code === "number") {
    const code = String(value.code).replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 32);
    if (code) result.errorCode = code;
  }
  return result;
}
