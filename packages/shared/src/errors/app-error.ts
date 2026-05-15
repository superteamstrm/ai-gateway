export abstract class AppError extends Error {
  abstract readonly statusCode: number;
  abstract readonly code: string;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class AuthError extends AppError {
  readonly statusCode = 401;
  readonly code = 'AUTH_FAILED';
}

export class ForbiddenError extends AppError {
  readonly statusCode = 403;
  readonly code = 'FORBIDDEN';
}

export class ValidationError extends AppError {
  readonly statusCode = 400;
  readonly code = 'VALIDATION';
}

export class NotFoundError extends AppError {
  readonly statusCode = 404;
  readonly code = 'NOT_FOUND';
}

export class RateLimitError extends AppError {
  readonly statusCode = 429;
  readonly code = 'RATE_LIMIT';
}

export class ProviderError extends AppError {
  readonly statusCode = 502;
  readonly code = 'PROVIDER_ERROR';
}

/**
 * Upstream provider returned 401 / 403. From the user's perspective the
 * gateway is misconfigured — our credentials are bad. Surfaces as 500 to
 * the client (we caused it), 'PROVIDER_AUTH_FAILED' in logs for operators.
 */
export class ProviderAuthError extends AppError {
  readonly statusCode = 500;
  readonly code = 'PROVIDER_AUTH_FAILED';
}

/**
 * Upstream provider returned 5xx or otherwise indicated it's not available.
 * Distinguished from `ProviderError` (catch-all) so dashboards can split
 * "provider down" from other proxy failures.
 */
export class ProviderUnavailableError extends AppError {
  readonly statusCode = 502;
  readonly code = 'PROVIDER_UNAVAILABLE';
}

export class TimeoutError extends AppError {
  readonly statusCode = 504;
  readonly code = 'TIMEOUT';
}
