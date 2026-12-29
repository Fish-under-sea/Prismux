import type { CallerScope } from "@prismux/protocol";

export class BusinessRouteError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "BusinessRouteError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasSecret(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

export function assertOwnerChief(trustedCallerScope: CallerScope, resourceName: string): void {
  if (trustedCallerScope !== "owner_chief") {
    throw new BusinessRouteError(
      403,
      "FORBIDDEN_SCOPE",
      `Scope "${trustedCallerScope}" is not permitted to access ${resourceName}.`,
    );
  }
}
