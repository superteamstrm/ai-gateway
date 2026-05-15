import { ValidationError } from '@ai-gateway/shared';
import { z } from 'zod';

/**
 * Gateway process configuration, parsed from env on startup.
 *
 * Zod with `.safeParse` runs once in `main()`. If anything is missing
 * or malformed we throw `ValidationError` synchronously — the process
 * never gets past `app.listen`. CLAUDE.md §11 forbids on-the-fly
 * fallbacks.
 *
 * Adding a new env var: add a field here, add a documented line in
 * `.env.example`, and (if it's required for runtime) make the Zod
 * field non-optional with `.min(1)` so a stray empty assignment in
 * a deployment manifest can't bypass the check.
 */
const ConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),

  /**
   * Default fal.ai API key. Mandatory: the process exits if missing
   * or empty (ARCHITECTURE.md §16 question 2; §6.2). Per-project
   * override `projects.fal_api_key` is optional and resolved at the
   * route layer as `project.fal_api_key ?? config.FAL_API_KEY`.
   *
   * Format: `<KEY_ID>:<SECRET>` exactly as fal provides; we pass it
   * verbatim after the `Key ` Authorization prefix.
   */
  FAL_API_KEY: z.string().min(1, 'FAL_API_KEY is required'),
});

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    throw new ValidationError(
      `Invalid environment configuration:\n${JSON.stringify(parsed.error.format(), null, 2)}`,
    );
  }
  return parsed.data;
}
