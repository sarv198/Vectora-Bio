/** An error from the data layer, in the API's `{error, message, details}` shape. */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ApiError";
  }

  get missingDatasets(): string[] {
    const value = this.details.missing_datasets;
    return Array.isArray(value) ? value.map(String) : [];
  }

  get hint(): string | null {
    return typeof this.details.hint === "string" ? this.details.hint : null;
  }
}

interface ValidationIssue {
  loc?: unknown[];
  msg?: string;
}

/** Normalizes an error body (the API's envelope, FastAPI's 422 body, or anything else). */
export function parseApiError(status: number, body: unknown): ApiError {
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    if (typeof record.error === "string" && typeof record.message === "string") {
      const details = record.details && typeof record.details === "object" ? record.details : {};
      return new ApiError(status, record.error, record.message, details as Record<string, unknown>);
    }
    if (Array.isArray(record.detail)) {
      const issues = (record.detail as ValidationIssue[]).map((issue) => {
        const field = (issue.loc ?? []).filter((part) => part !== "body").join(".");
        return field ? `${field}: ${issue.msg ?? "invalid"}` : (issue.msg ?? "invalid");
      });
      return new ApiError(status, "validation_error", issues.join("; ") || "Invalid request.", { issues });
    }
    if (typeof record.detail === "string") {
      return new ApiError(status, "http_error", record.detail);
    }
  }
  return new ApiError(status, "http_error", `Request failed with status ${status}.`);
}
