import { createHash, timingSafeEqual } from 'node:crypto';
import { AuthError, ValidationError } from '@ai-gateway/shared';
import type { FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';

/**
 * Header carrying the admin credential.
 *
 * Deliberately NOT `Authorization`. The tenant auth plugin routes any
 * bearer token by prefix (`agw_live_`/`agw_test_` → API key, else
 * Firebase JWT), and reusing that header for a credential with entirely
 * different authority invites exactly one mistake: a tenant key pasted
 * into an admin call, or an admin key pasted into a tenant call, with
 * the receiving side happily trying the wrong verifier. A separate
 * header makes the two credentials structurally unmixable, and makes an
 * accidental admin key in a mobile client's Authorization header inert.
 */
export const ADMIN_KEY_HEADER = 'x-admin-key';

export interface AdminAuthPluginOptions {
  /** The configured admin key. Must be non-empty. */
  readonly adminKey: string;
}

/**
 * Constant-time comparison that does not leak length through timing.
 *
 * `timingSafeEqual` throws on length mismatch, which would itself be an
 * oracle, so both sides are hashed to a fixed width first. Hashing is
 * not for secrecy here — the key is already in memory — it is purely to
 * make every comparison the same size.
 */
function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

const adminAuthPluginImpl: FastifyPluginAsync<AdminAuthPluginOptions> = async (app, opts) => {
  if (opts.adminKey.length === 0) {
    // Fail at boot, not per request. An empty admin key would make the
    // comparison below succeed for a caller sending an empty header.
    throw new ValidationError('adminAuthPlugin: adminKey must be non-empty');
  }

  app.addHook('onRequest', async (request) => {
    // Node joins duplicate values of an ordinary header into a single
    // comma-separated string, so the array branch is unreachable for this
    // header in practice — it exists because the type is
    // `string | string[] | undefined`. Either way a duplicated header
    // fails the comparison below and is refused, which is the outcome we
    // want: two different credentials on one request is anomalous, and
    // honouring whichever copy arrived first would make authentication
    // depend on ordering nobody controls. Pinned by a plugin test.
    const header = request.headers[ADMIN_KEY_HEADER];
    const presented = Array.isArray(header) ? header.join(',') : header;
    if (!presented) {
      throw new AuthError(`Missing ${ADMIN_KEY_HEADER} header`);
    }
    if (!safeEqual(presented, opts.adminKey)) {
      // ONE message for every wrong key, whatever it was. That is the
      // property worth protecting: a caller must not be able to tell a
      // random guess from a near-miss, which together with the
      // constant-time compare above is what stops the key being probed
      // character by character.
      //
      // This message DOES differ from the missing-header one above, and
      // that is deliberate. "You sent no credential" tells an attacker
      // nothing they did not already know, while it saves a legitimate
      // operator an hour of debugging a proxy that strips the header.
      // The distinction to hide is wrong-vs-nearly-right, not
      // absent-vs-present. Pinned by a plugin test.
      throw new AuthError('Invalid admin credential');
    }

    // Audit line. This credential reads EVERY tenant's usage and spend,
    // and the system has no per-credential usage tracking of its own
    // (`api_keys.last_used_at` is written by nothing outside its test),
    // so this log is the only forensic record that a cross-tenant read
    // happened. Never log the key or any prefix of it.
    request.log.info(
      {
        event: 'admin_read',
        route: request.url,
        method: request.method,
        remoteAddress: request.ip,
      },
      'admin credential accepted',
    );
  });
};

/**
 * Authenticates the admin usage export.
 *
 * ## Why this is a plugin of its own and not a branch in `authPlugin`
 *
 * The tenant auth hook establishes an invariant the whole codebase
 * leans on: `request.authContext.project` is the ONLY project a request
 * may ever touch. `RequestsRepo.findById(id, projectId)` returns null
 * rather than 403 on a cross-project id specifically to avoid leaking
 * existence, and a route test pins that `/v1/stats/me` never reads a
 * project id from the query string.
 *
 * An admin read breaks that invariant by design. Putting it behind the
 * same hook would mean every tenant route now runs code that CAN select
 * another project, one `if` away from being reachable. Mounting it on a
 * sibling Fastify scope instead means the tenant hook is not merely
 * bypassed — it is not registered, and `request.authContext` is never
 * populated, so a handler that tried to read it would fail loudly.
 *
 * `fp`-wrapped so the hook lifts into the scope it is registered in,
 * matching `authPlugin`'s own convention.
 */
export const adminAuthPlugin = fp(adminAuthPluginImpl, { name: 'admin-auth' });
