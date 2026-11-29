import type { CorsFeatureOptions } from '@darmawanweb/ais-its-nest/http';

/**
 * Response header of `GET /safety/vessels`: `true` when more vessel states
 * matched than `limit`. Exposed to cross-origin browsers ({@link SAFETY_CORS}).
 */
export const TRUNCATED_HEADER = 'X-Truncated';

/**
 * CORS of the service, used by `server.ts` and the tests: besides the kit's
 * defaults (`X-Request-Id`, `Retry-After`, `WWW-Authenticate`, `ETag`,
 * `Location`), cross-origin browser clients may read `X-Truncated`.
 */
export const SAFETY_CORS: CorsFeatureOptions = {
  exposedHeaders: [TRUNCATED_HEADER],
};
