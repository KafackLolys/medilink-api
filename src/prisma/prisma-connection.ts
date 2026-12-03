/**
 * Build a conservative Prisma connection URL for serverless deployments.
 *
 * Supabase Transaction Pooler (port 6543) is the recommended runtime endpoint
 * for Vercel/serverless workloads. A single Prisma connection per function
 * instance prevents each warm instance from consuming a large part of the
 * project's small shared pool.
 */
export function buildPrismaDatasourceUrl(
  rawUrl: string | undefined,
  options: { connectionLimit?: number } = {},
): string | undefined {
  if (!rawUrl) return undefined;

  const url = new URL(rawUrl);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error('DATABASE_URL must be a PostgreSQL connection URL');
  }

  const connectionLimit = Math.max(1, Math.floor(options.connectionLimit ?? 1));
  url.searchParams.set('connection_limit', String(connectionLimit));

  // Supabase's pooler is PgBouncer. Prisma must avoid prepared statements
  // when using its transaction pooler endpoint.
  if (
    url.hostname.endsWith('.pooler.supabase.com') ||
    url.port === '6543'
  ) {
    url.searchParams.set('pgbouncer', 'true');
  }

  return url.toString();
}
