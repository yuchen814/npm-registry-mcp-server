/**
 * Sentry instrumentation for npm-registry-mcp-server.
 *
 * Repository: https://github.com/yuchen814/npm-registry-mcp-server
 *
 * This module MUST be evaluated before any other application module so that
 * Sentry can patch Node core modules (http, fs, ...) and pick up async context.
 *
 * It is loaded two ways, both of which guarantee "Sentry before server":
 *   1. `node --import ./dist/instrument.js ./dist/server.js`  (npm start — preferred,
 *      gives the SDK a chance to instrument everything, including Node internals)
 *   2. As the very first `import` in server.ts, so running `tsx server.ts`
 *      directly is still instrumented.
 *
 * Calling Sentry.init() twice is not desirable, so initialization is guarded below.
 */
import * as Sentry from '@sentry/node';

/**
 * The DSN is read exclusively from the environment — never hardcoded.
 * If SENTRY_DSN is absent the SDK is initialized in a disabled state, so the
 * server still runs locally (and in CI) without any Sentry project configured.
 */
const dsn = process.env.SENTRY_DSN;

const environment = process.env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV ?? 'development';
const isProduction = environment === 'production';

/** Guard against double-init when both loading strategies above are active. */
const alreadyInitialized = Sentry.getClient() !== undefined;

if (!alreadyInitialized) {
  Sentry.init({
    dsn,

    // Explicitly disable when no DSN is supplied instead of failing to boot.
    enabled: Boolean(dsn),

    environment,
    release: process.env.SENTRY_RELEASE,

    // Full traces while developing, sampled in production to control volume.
    tracesSampleRate: isProduction ? 0.1 : 1,

    // Richer stack frames for registry/network failures.
    includeLocalVariables: true,

    // Structured logs (Sentry.logger.*) shipped alongside errors.
    enableLogs: true,

    /**
     * CRITICAL for stdio MCP servers: stdout is the JSON-RPC channel.
     * Sentry's debug logger writes to the console, which would corrupt the
     * protocol stream, so it must stay off.
     */
    debug: false,
  });

  Sentry.setTag('mcp.server', 'npm-registry-mcp-server');
  Sentry.setTag('mcp.transport', 'stdio');
}

if (!dsn) {
  // stderr only — stdout belongs to the MCP protocol.
  process.stderr.write(
    '[npm-registry-mcp-server] SENTRY_DSN is not set; Sentry reporting is disabled.\n',
  );
}

/** Flush buffered Sentry events before the process exits. */
export async function flushSentry(timeoutMs = 2000): Promise<void> {
  if (!dsn) {
    return;
  }

  try {
    await Sentry.flush(timeoutMs);
  } catch {
    // Never let telemetry teardown block shutdown.
  }
}

export { Sentry };
