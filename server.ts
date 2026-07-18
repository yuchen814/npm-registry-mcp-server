#!/usr/bin/env node
/**
 * npm-registry-mcp-server — Model Context Protocol server for npm registry
 * metadata lookups.
 *
 * Repository: https://github.com/yuchen814/npm-registry-mcp-server
 *
 * Powered by the `package-json` module (sindresorhus/package-json), which
 * fetches package metadata from the npm registry — or any registry configured
 * through `.npmrc` — with support for scoped packages, dist-tags, and semver
 * ranges, including authenticated/private registries.
 *
 * Sentry error monitoring is initialized before the MCP server is constructed
 * or connected. The DSN is read from the SENTRY_DSN environment variable; when
 * unset, the Sentry SDK is disabled and the server runs normally without it.
 */

import * as Sentry from "@sentry/node";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import packageJson, {
	PackageNotFoundError,
	VersionNotFoundError,
} from "package-json";
import { z } from "zod";

const SERVER_NAME = "npm-registry-mcp-server";
const SERVER_VERSION = "1.0.0";
const REPO_URL = "https://github.com/yuchen814/npm-registry-mcp-server";

// ---------------------------------------------------------------------------
// Sentry — initialized first, before the MCP server is created or started.
// (ES module imports above are hoisted; this is the first statement executed.)
// ---------------------------------------------------------------------------
Sentry.init({
	dsn: process.env.SENTRY_DSN,
	enabled: Boolean(process.env.SENTRY_DSN),
	environment:
		process.env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV ?? "production",
	release: `${SERVER_NAME}@${SERVER_VERSION}`,
	// Sample rate for performance tracing of MCP requests (0.0 – 1.0).
	tracesSampleRate: Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? "0.1"),
	sendDefaultPii: false,
});

// ---------------------------------------------------------------------------
// Input validation (zod)
// ---------------------------------------------------------------------------

/**
 * npm package name: lowercase, URL-safe, max 214 chars, optionally scoped
 * (e.g. `react`, `package-json`, `@sindresorhus/df`).
 */
const packageNameSchema = z
	.string()
	.trim()
	.min(1, "Package name must not be empty")
	.max(214, "npm package names are limited to 214 characters")
	.regex(
		/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/,
		"Must be a valid npm package name (lowercase; scoped packages like @scope/name are supported)",
	)
	.describe(
		"Name of the npm package, e.g. `react` or a scoped name like `@sindresorhus/df`.",
	);

/**
 * Version selector, matching what `package-json` accepts: an exact version
 * (`1.2.3`), a dist-tag (`latest`, `next`, ...), or any semver range supported
 * by the `semver` module (`1`, `1.2`, `^1.2.3`, `~1.2.3`).
 */
const versionSchema = z
	.string()
	.trim()
	.min(1, "Version must not be empty")
	.optional()
	.describe(
		"Package version to resolve: an exact version such as `1.0.0`, a dist-tag such as `latest`, or a semver range such as `1`, `1.2`, `^1.2.3`, or `~1.2.3`. Defaults to `latest`.",
	);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toolError(message: string): CallToolResult {
	return {
		content: [{ type: "text", text: message }],
		isError: true,
	};
}

/**
 * Maps errors to tool results. Expected registry lookup failures
 * (PackageNotFoundError / VersionNotFoundError) are returned as-is and NOT
 * reported to Sentry; anything else is captured and flushed first.
 */
async function handleToolFailure(
	error: unknown,
	tool: string,
): Promise<CallToolResult> {
	if (
		error instanceof PackageNotFoundError ||
		error instanceof VersionNotFoundError
	) {
		return toolError(error.message);
	}

	Sentry.captureException(error, { tags: { tool } });
	await Sentry.flush(2000);

	const message = error instanceof Error ? error.message : String(error);
	return toolError(`Unexpected error while querying the npm registry: ${message}`);
}

// ---------------------------------------------------------------------------
// MCP server + tools
// ---------------------------------------------------------------------------

const server = Sentry.wrapMcpServerWithSentry(
	new McpServer(
		{
			name: SERVER_NAME,
			version: SERVER_VERSION,
			title: "npm Registry MCP Server",
			websiteUrl: REPO_URL,
		},
		{
			instructions:
				`Look up npm package metadata straight from the npm registry (or the registry configured via .npmrc). ` +
				`Use get_package_metadata for a single resolved version (supports dist-tags and semver ranges) ` +
				`and get_package_versions to list every published version and dist-tag of a package. ` +
				`Source: ${REPO_URL}`,
		},
	),
);

server.registerTool(
	"get_package_metadata",
	{
		title: "Get npm package metadata",
		description:
			"Fetch metadata for a package from the npm registry using the `package-json` module. " +
			"Resolves an exact version, dist-tag (e.g. `latest`), or semver range (e.g. `^1.2.3`) — " +
			"scoped packages are supported. Optionally return full (non-abbreviated) metadata or the " +
			"registry main entry containing all versions.",
		inputSchema: {
			packageName: packageNameSchema,
			version: versionSchema,
			fullMetadata: z
				.boolean()
				.optional()
				.describe(
					"Return the full metadata object instead of the abbreviated one (slower). Defaults to false.",
				),
			allVersions: z
				.boolean()
				.optional()
				.describe(
					"Return the registry main entry containing all versions of the package. Defaults to false.",
				),
			omitDeprecated: z
				.boolean()
				.optional()
				.describe(
					"Omit deprecated versions when resolving semver ranges. Explicit versions and dist-tags still resolve even if deprecated. Defaults to true.",
				),
		},
		outputSchema: {
			metadata: z
				.record(z.unknown())
				.describe("The package metadata object returned by the npm registry."),
		},
	},
	async ({ packageName, version, fullMetadata, allVersions, omitDeprecated }) => {
		try {
			const metadata = await packageJson(packageName, {
				version,
				fullMetadata,
				allVersions,
				omitDeprecated,
			});

			return {
				content: [
					{ type: "text" as const, text: JSON.stringify(metadata, null, 2) },
				],
				structuredContent: { metadata },
			};
		} catch (error) {
			return handleToolFailure(error, "get_package_metadata");
		}
	},
);

server.registerTool(
	"get_package_versions",
	{
		title: "List npm package versions",
		description:
			"List every published version and all dist-tags (e.g. `latest`, `next`) of a package " +
			"from the npm registry. Useful for checking what releases exist before pinning a dependency.",
		inputSchema: {
			packageName: packageNameSchema,
		},
		outputSchema: {
			name: z.string().describe("The package name."),
			distTags: z
				.record(z.string())
				.describe("Mapping of dist-tag to version, e.g. { latest: '10.0.1' }."),
			versions: z
				.array(z.string())
				.describe("All published version numbers, in registry order."),
			total: z.number().int().describe("Total number of published versions."),
		},
	},
	async ({ packageName }) => {
		try {
			const metadata = await packageJson(packageName, { allVersions: true });

			const versions = Object.keys(metadata.versions ?? {});
			const structured = {
				name: metadata.name,
				distTags: (metadata["dist-tags"] ?? {}) as Record<string, string>,
				versions,
				total: versions.length,
			};

			return {
				content: [
					{ type: "text" as const, text: JSON.stringify(structured, null, 2) },
				],
				structuredContent: structured,
			};
		} catch (error) {
			return handleToolFailure(error, "get_package_versions");
		}
	},
);

// ---------------------------------------------------------------------------
// Startup / lifecycle
// ---------------------------------------------------------------------------

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
	if (shuttingDown) return;
	shuttingDown = true;
	console.error(`${SERVER_NAME}: received ${signal}, shutting down`);
	try {
		await server.close();
	} finally {
		await Sentry.flush(2000);
		process.exit(0);
	}
}

async function main(): Promise<void> {
	process.on("SIGINT", () => void shutdown("SIGINT"));
	process.on("SIGTERM", () => void shutdown("SIGTERM"));

	const transport = new StdioServerTransport();
	await server.connect(transport);

	// stdio transport owns stdout (JSON-RPC); diagnostics go to stderr only.
	console.error(
		`${SERVER_NAME} v${SERVER_VERSION} running on stdio ` +
			`(Sentry ${process.env.SENTRY_DSN ? "enabled" : "disabled — set SENTRY_DSN to enable"})`,
	);
}

main().catch(async (error) => {
	Sentry.captureException(error);
	await Sentry.flush(2000);
	console.error(`${SERVER_NAME}: fatal error during startup:`, error);
	process.exit(1);
});
