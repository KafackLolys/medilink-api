import { buildPrismaDatasourceUrl } from './prisma-connection';

describe('buildPrismaDatasourceUrl', () => {
  it('limits each serverless Prisma instance to one connection by default', () => {
    const result = buildPrismaDatasourceUrl(
      'postgresql://user:password@db.example.com:5432/medilink',
    );

    expect(new URL(result!).searchParams.get('connection_limit')).toBe('1');
  });

  it('adds PgBouncer compatibility for the Supabase transaction pooler', () => {
    const result = buildPrismaDatasourceUrl(
      'postgresql://user:password@aws-0-eu-central-1.pooler.supabase.com:6543/postgres?sslmode=require',
    );
    const parsed = new URL(result!);

    expect(parsed.searchParams.get('connection_limit')).toBe('1');
    expect(parsed.searchParams.get('pgbouncer')).toBe('true');
    expect(parsed.searchParams.get('sslmode')).toBe('require');
  });

  it('preserves an explicit connection limit from deployment configuration', () => {
    const result = buildPrismaDatasourceUrl(
      'postgresql://user:password@db.example.com:5432/medilink',
      { connectionLimit: 2 },
    );

    expect(new URL(result!).searchParams.get('connection_limit')).toBe('2');
  });

  it('rejects non-PostgreSQL URLs', () => {
    expect(() => buildPrismaDatasourceUrl('https://example.com')).toThrow(
      'DATABASE_URL must be a PostgreSQL connection URL',
    );
  });

  it('leaves an unset URL unset for Prisma to report its standard configuration error', () => {
    expect(buildPrismaDatasourceUrl(undefined)).toBeUndefined();
  });
});
