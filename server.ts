#!/usr/bin/env node
/**
 * npm-registry-mcp-server
 * =======================
 *
 * GitHub repository: https://github.com/yuchen814/npm-registry-mcp-server
 *
 * A Model Context Protocol (MCP) server that exposes npm registry metadata
 * lookups as tools. All registry access is delegated to `package-json`
 * (https://github.com/sindresorhus/package-json), so behaviour — including
 * `.npmrc` resolution, scoped packages, private registries, bearer/basic auth,
 * dist-tags and semver range resolution — matches npm itself.
 *
 * Transport: stdio (JSON-RPC over stdin/stdout).
 *
 * IMPORTANT: stdout is reserved for the MCP protocol. Every diagnostic message
 * in this file goes to stderr; writing to stdout would corrupt the stream.
 */

// -----------------------------------------------------------------------------
// Sentry MUST be the first import so that it is initialized before the server
// (and before any module it instruments) is loaded. `./instrument.js` calls
// Sentry.init() with the DSN read from the SENTRY_DSN environment variable.
// -----------------------------------------------------------------------------
import { Sentry, flushSentry } from './instrument.js';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import packageJson, { PackageNotFoundError, VersionNotFoundError } from 'package-json';

/** Canonical location of this server's source. Also surfaced in server metadata. */
const REPOSITORY_URL = 'https://github.com/yuchen814/npm-registry-mcp-server';

const SERVER_NAME = 'npm-registry-mcp-server';
const SERVER_VERSION = '1.0.0';

// -----------------------------------------------------------------------------
// package-json interop
// -----------------------------------------------------------------------------

/**
 * Options accepted by `packageJson()`, mirroring the upstream README exactly.
 * https://github.com/sindresorhus/package-json#packagejsonpackagename-options
 */
type RegistryLookupOptions = {
  /** Version, dist-tag, or semver range. Defaults to `latest` upstream. */
  version?: string;
  /** Request the full (non-abbreviated) metadata document. */
  fullMetadata?: boolean;
  /** Return the registry's main entry containing every version. */
  allVersions?: boolean;
  /** Override the auto-detected registry (internal tooling only). */
  registryUrl?: string;
  /** Omit versions flagged deprecated on the registry. Defaults to `true`. */
  omitDeprecated?: boolean;
};

/**
 * `package-json` ships conditional overloads that narrow its return type from
 * the literal values of `fullMetadata` / `allVersions`. Those literals are not
 * statically known here (they come from tool arguments), so the overloads can't
 * resolve. Registry documents are dynamic JSON anyway, so we bind a single
 * honest signature and treat the payload as an opaque JSON object.
 */
const fetchFromRegistry = packageJson as unknown as (
  packageName: string,
  options?: RegistryLookupOptions,
) => Promise<Record<string, unknown>>;

// -----------------------------------------------------------------------------
// Shared zod building blocks
// -----------------------------------------------------------------------------

/**
 * npm package name rules: optionally scoped, lowercase, URL-safe, <= 214 chars.
 * Matches `validate-npm-package-name` for new packages.
 */
const packageNameSchema = z
  .string()
  .trim()
  .min(1, 'Package name must not be empty.')
  .max(214, 'Package names cannot exceed 214 characters.')
  .regex(
    /^(?:@[a-z0-9-*~][a-z0-9-*._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/,
    'Invalid npm package name. Use e.g. "ava" or a scoped name like "@sindresorhus/df".',
  )
  .describe('npm package name. Scoped packages are supported, e.g. "@sindresorhus/df".');

/**
 * Deliberately permissive: this field accepts an exact version (`1.0.0`), a
 * dist-tag (`latest`, `next`, `beta`), or any semver range (`1`, `1.2`,
 * `^1.2.3`, `~1.2.3`). Validating as strict semver would reject dist-tags.
 */
const versionSchema = z
  .string()
  .trim()
  .min(1, 'Version must not be empty.')
  .max(100, 'Version specifier is unreasonably long.')
  .describe(
    'Optional version, dist-tag, or semver range. Defaults to "latest". ' +
      'Examples: "1.0.0", "next", "1" (latest 1.x.x), "1.2" (latest 1.2.x), "^1.2.3", "~1.2.3".',
  );

const registryUrlSchema = z
  .string()
  .trim()
  .url('registryUrl must be a valid absolute URL.')
  .describe(
    'Optional registry URL override. Defaults to the registry inferred from npm ' +
      'defaults and .npmrc. Intended for internal tooling only.',
  );

// -----------------------------------------------------------------------------
// Error handling
// -----------------------------------------------------------------------------

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

function textResult(text: string, structuredContent?: Record<string, unknown>): ToolResult {
  return structuredContent === undefined
    ? { content: [{ type: 'text', text }] }
    : { content: [{ type: 'text', text }], structuredContent };
}

function errorResult(text: string): ToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

/**
 * Runs a tool body inside a Sentry span with consistent error semantics:
 *
 *  - `PackageNotFoundError` / `VersionNotFoundError` are *expected* outcomes of a
 *    lookup. They are returned to the caller as tool errors and recorded as
 *    breadcrumbs only — reporting them to Sentry would bury real defects in noise.
 *  - Anything else (network failure, registry 5xx, auth problem, bug) is captured
 *    to Sentry with context, then surfaced to the caller as a tool error rather
 *    than crashing the server.
 */
async function runTool(
  toolName: string,
  packageName: string,
  body: () => Promise<ToolResult>,
): Promise<ToolResult> {
  return Sentry.startSpan(
    { name: `mcp.tool/${toolName}`, op: 'mcp.tool', attributes: { 'npm.package': packageName } },
    async () => {
      try {
        return await body();
      } catch (error) {
        if (error instanceof PackageNotFoundError || error instanceof VersionNotFoundError) {
          Sentry.addBreadcrumb({
            category: 'npm.registry',
            level: 'info',
            message: error.message,
            data: { tool: toolName, packageName },
          });

          return errorResult(error.message);
        }

        Sentry.captureException(error, scope => {
          scope.setTag('mcp.tool', toolName);
          scope.setContext('npm', { packageName });
          return scope;
        });

        const detail = error instanceof Error ? error.message : String(error);
        return errorResult(`Failed to query the npm registry for "${packageName}": ${detail}`);
      }
    },
  );
}

// -----------------------------------------------------------------------------
// Server
// -----------------------------------------------------------------------------

function createServer(): McpServer {
  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
      title: 'npm Registry Metadata',
    },
    {
      instructions:
        'Look up package metadata from the npm registry (or any npm-compatible registry ' +
        `configured via .npmrc). Source: ${REPOSITORY_URL}`,
    },
  );

  // ---------------------------------------------------------------------------
  // Tool: get_npm_package_metadata
  // ---------------------------------------------------------------------------
  server.registerTool(
    'get_npm_package_metadata',
    {
      title: 'Get npm package metadata',
      description:
        'Fetch metadata for a package from the npm registry. Requires a package name and ' +
        'optionally accepts a version, dist-tag, or semver range (defaults to "latest"). ' +
        'By default an abbreviated metadata document is returned for performance; set ' +
        'fullMetadata to true for the complete document. Set allVersions to true to get the ' +
        "registry's main entry containing every version (this takes precedence over version). " +
        'Works with scoped and private packages, honouring .npmrc registry and auth settings.',
      inputSchema: {
        packageName: packageNameSchema,
        version: versionSchema.optional(),
        fullMetadata: z
          .boolean()
          .default(false)
          .describe(
            'Return the full metadata document instead of the abbreviated one. Slower but complete.',
          ),
        allVersions: z
          .boolean()
          .default(false)
          .describe(
            "Return the registry's main entry containing all versions. Overrides `version`.",
          ),
        registryUrl: registryUrlSchema.optional(),
        omitDeprecated: z
          .boolean()
          .default(true)
          .describe(
            'Omit versions marked deprecated on the registry. An explicit version or dist-tag ' +
              'is still returned even when deprecated.',
          ),
      },
      outputSchema: {
        packageName: z.string(),
        requestedVersion: z.string().optional(),
        resolvedVersion: z.string().optional(),
        fullMetadata: z.boolean(),
        allVersions: z.boolean(),
        omitDeprecated: z.boolean(),
        registryUrl: z.string().optional(),
        metadata: z.record(z.unknown()).describe('Raw metadata document from the registry.'),
      },
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ packageName, version, fullMetadata, allVersions, registryUrl, omitDeprecated }) =>
      runTool('get_npm_package_metadata', packageName, async () => {
        const metadata = await fetchFromRegistry(packageName, {
          version,
          fullMetadata,
          allVersions,
          registryUrl,
          omitDeprecated,
        });

        // Present when a single version was resolved; absent for `allVersions`.
        const resolvedVersion =
          typeof metadata.version === 'string' ? metadata.version : undefined;

        const structuredContent = {
          packageName,
          requestedVersion: version,
          resolvedVersion,
          fullMetadata,
          allVersions,
          omitDeprecated,
          registryUrl,
          metadata,
        };

        const heading = allVersions
          ? `All registry metadata for "${packageName}"`
          : `Metadata for "${packageName}"@${resolvedVersion ?? version ?? 'latest'}`;

        return textResult(`${heading}\n\n${JSON.stringify(metadata, null, 2)}`, structuredContent);
      }),
  );

  // ---------------------------------------------------------------------------
  // Tool: list_npm_package_versions
  // ---------------------------------------------------------------------------
  server.registerTool(
    'list_npm_package_versions',
    {
      title: 'List npm package versions',
      description:
        'List published version numbers and dist-tags for a package from the npm registry, ' +
        'newest first. Useful for checking what versions exist before requesting metadata ' +
        'for a specific one.',
      inputSchema: {
        packageName: packageNameSchema,
        limit: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .default(100)
          .describe(
            'Maximum number of versions to return, newest first. `totalVersions` always ' +
              'reports the untruncated count.',
          ),
        registryUrl: registryUrlSchema.optional(),
      },
      outputSchema: {
        packageName: z.string(),
        totalVersions: z.number().int(),
        versions: z.array(z.string()).describe('Published versions, newest first.'),
        distTags: z.record(z.string()).describe('Map of dist-tag to version.'),
        latest: z.string().optional(),
        truncated: z.boolean(),
      },
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ packageName, limit, registryUrl }) =>
      runTool('list_npm_package_versions', packageName, async () => {
        const document = await fetchFromRegistry(packageName, {
          allVersions: true,
          registryUrl,
        });

        const versionsRecord = (document.versions ?? {}) as Record<string, unknown>;
        // The registry lists versions in publish order; reverse for newest first.
        const allVersionNumbers = Object.keys(versionsRecord).reverse();
        const distTags = (document['dist-tags'] ?? {}) as Record<string, string>;

        const versions = allVersionNumbers.slice(0, limit);
        const truncated = versions.length < allVersionNumbers.length;

        const structuredContent = {
          packageName,
          totalVersions: allVersionNumbers.length,
          versions,
          distTags,
          latest: distTags.latest,
          truncated,
        };

        const tagLines = Object.entries(distTags)
          .map(([tag, tagVersion]) => `  ${tag} -> ${tagVersion}`)
          .join('\n');

        const summary = [
          `"${packageName}" has ${allVersionNumbers.length} published version(s).`,
          tagLines ? `\nDist-tags:\n${tagLines}` : '',
          `\nVersions (newest first${truncated ? `, showing ${versions.length}` : ''}):`,
          versions.join(', '),
        ]
          .filter(Boolean)
          .join('\n');

        return textResult(summary, structuredContent);
      }),
  );

  return server;
}

// -----------------------------------------------------------------------------
// Lifecycle
// -----------------------------------------------------------------------------

async function main(): Promise<void> {
  const server = createServer();
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async (reason: string, exitCode = 0): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    process.stderr.write(`[${SERVER_NAME}] shutting down (${reason})\n`);

    try {
      await server.close();
    } catch (error) {
      Sentry.captureException(error);
    }

    await flushSentry();
    process.exit(exitCode);
  };

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      void shutdown(signal);
    });
  }

  await server.connect(transport);

  process.stderr.write(
    `[${SERVER_NAME}] v${SERVER_VERSION} listening on stdio — ${REPOSITORY_URL}\n`,
  );
}

main().catch(async error => {
  Sentry.captureException(error);
  process.stderr.write(
    `[${SERVER_NAME}] fatal: ${error instanceof Error ? error.stack : String(error)}\n`,
  );
  await flushSentry();
  process.exit(1);
});
