import { z } from 'zod';
import { ValidationError } from '../errors/index.js';

export type ProjectId = string & { readonly __brand: 'ProjectId' };
export type RequestId = string & { readonly __brand: 'RequestId' };
export type ApiKeyId = string & { readonly __brand: 'ApiKeyId' };
export type FalRequestId = string & { readonly __brand: 'FalRequestId' };

const uuidSchema = z.string().uuid();

export function toProjectId(value: string): ProjectId {
  const parsed = uuidSchema.safeParse(value);
  if (!parsed.success) {
    throw new ValidationError(`Invalid ProjectId: expected UUID, got ${JSON.stringify(value)}`);
  }
  return parsed.data as ProjectId;
}

export function toRequestId(value: string): RequestId {
  const parsed = uuidSchema.safeParse(value);
  if (!parsed.success) {
    throw new ValidationError(`Invalid RequestId: expected UUID, got ${JSON.stringify(value)}`);
  }
  return parsed.data as RequestId;
}

export function toApiKeyId(value: string): ApiKeyId {
  const parsed = uuidSchema.safeParse(value);
  if (!parsed.success) {
    throw new ValidationError(`Invalid ApiKeyId: expected UUID, got ${JSON.stringify(value)}`);
  }
  return parsed.data as ApiKeyId;
}

const falRequestIdSchema = z.string().min(1);

export function toFalRequestId(value: string): FalRequestId {
  const parsed = falRequestIdSchema.safeParse(value);
  if (!parsed.success) {
    throw new ValidationError(
      `Invalid FalRequestId: expected non-empty string, got ${JSON.stringify(value)}`,
    );
  }
  return parsed.data as FalRequestId;
}
