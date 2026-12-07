/** A personal MCP URL's path: `/u/<64 hex>/mcp` (urls.ts). Kept apart so it imports nothing. */
const PATH = /^\/u\/([0-9a-f]{64})\/mcp$/

/** The secret in a personal URL's path, or null for any other path. */
export function personalSecret(pathname: string): string | null {
  return PATH.exec(pathname)?.[1] ?? null
}
