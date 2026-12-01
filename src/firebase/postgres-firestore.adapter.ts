import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { Timestamp } from 'firebase-admin/firestore';

type PrismaHandle = PrismaClient | Prisma.TransactionClient;
type Operator = '=' | '==' | '!=' | '<' | '<=' | '>' | '>=' | 'in' | 'not-in' | 'array-contains' | 'array-contains-any';
type Filter = { field: string; operator: Operator; value: unknown };
type Ordering = { field: string; direction: 'asc' | 'desc' };
type Write = { kind: 'set' | 'update' | 'create' | 'delete'; ref: PgDocumentReference; data?: Record<string, unknown>; merge?: boolean };

const TRANSIENT_READ_CODES = new Set(['P1001', 'P1002', 'P1017', 'P2024']);

async function readWithRetry<T>(db: PrismaHandle, read: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await read();
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error
        ? String((error as { code: unknown }).code)
        : '';
      const canReconnect = '$connect' in db && typeof db.$connect === 'function';
      if (!TRANSIENT_READ_CODES.has(code) || !canReconnect || attempt >= 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 300 * 2 ** attempt));
      try {
        await db.$connect();
      } catch {
        // Retry the read; if the connection remains unavailable, preserve its Prisma error.
      }
    }
  }
}

function encode(value: unknown): Prisma.InputJsonValue {
  if (value instanceof Date) return { __medilinkDate: value.toISOString() };
  if (value instanceof Timestamp) return { __medilinkDate: value.toDate().toISOString() };
  if (Array.isArray(value)) return value.map((item) => encode(item));
  if (value && typeof value === 'object') {
    if ('toDate' in value && typeof value.toDate === 'function') {
      return { __medilinkDate: (value.toDate() as Date).toISOString() };
    }
    return Object.fromEntries(
      Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => [key, encode(item)]),
    ) as Prisma.InputJsonObject;
  }
  if (value === undefined) return null as unknown as Prisma.InputJsonValue;
  return value as Prisma.InputJsonValue;
}

function decode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decode);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.__medilinkDate === 'string') {
      return Timestamp.fromDate(new Date(record.__medilinkDate));
    }
    return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, decode(item)]));
  }
  return value;
}

function valueAt(data: unknown, field: string): unknown {
  return field.split('.').reduce<unknown>((current, key) => {
    if (current && typeof current === 'object') return (current as Record<string, unknown>)[key];
    return undefined;
  }, data);
}

function comparable(value: unknown): unknown {
  if (value instanceof Timestamp) return value.toDate().getTime();
  if (value instanceof Date) return value.getTime();
  if (Array.isArray(value)) return value.map(comparable);
  if (value && typeof value === 'object' && 'toDate' in value && typeof value.toDate === 'function') {
    return (value.toDate() as Date).getTime();
  }
  return value;
}

function equal(left: unknown, right: unknown): boolean {
  const a = comparable(left);
  const b = comparable(right);
  if (a === b) return true;
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return false;
}

function matches(data: unknown, filter: Filter): boolean {
  const actual = valueAt(data, filter.field);
  const expected = filter.value;
  const a = comparable(actual) as any;
  const b = comparable(expected) as any;
  switch (filter.operator) {
    case '=':
    case '==': return equal(actual, expected);
    case '!=': return !equal(actual, expected);
    case '<': return a < b;
    case '<=': return a <= b;
    case '>': return a > b;
    case '>=': return a >= b;
    case 'in': return Array.isArray(expected) && expected.some((item) => equal(actual, item));
    case 'not-in': return Array.isArray(expected) && !expected.some((item) => equal(actual, item));
    case 'array-contains': return Array.isArray(actual) && actual.some((item) => equal(item, expected));
    case 'array-contains-any': return Array.isArray(actual) && Array.isArray(expected) && actual.some((item) => expected.some((candidate) => equal(item, candidate)));
  }
}

function setAt(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.');
  const last = parts.pop()!;
  let node = target;
  for (const part of parts) {
    const child = node[part];
    if (!child || typeof child !== 'object' || Array.isArray(child)) node[part] = {};
    node = node[part] as Record<string, unknown>;
  }
  node[last] = value;
}

function mergeData(oldData: Record<string, unknown>, newData: Record<string, unknown>): Record<string, unknown> {
  const result = { ...oldData };
  for (const [key, value] of Object.entries(newData)) {
    if (key.includes('.')) setAt(result, key, value);
    else result[key] = value;
  }
  return result;
}

class PgDocumentSnapshot {
  readonly exists: boolean;
  readonly id: string;
  readonly ref: PgDocumentReference;

  constructor(ref: PgDocumentReference, private readonly stored?: unknown) {
    this.ref = ref;
    this.id = ref.id;
    this.exists = stored !== undefined;
  }

  data(): Record<string, unknown> | undefined {
    return this.stored === undefined ? undefined : decode(this.stored) as Record<string, unknown>;
  }

  get(field: string): unknown {
    return valueAt(this.data(), field);
  }
}

class PgQuerySnapshot {
  readonly docs: PgDocumentSnapshot[];
  readonly size: number;
  readonly empty: boolean;

  constructor(docs: PgDocumentSnapshot[]) {
    this.docs = docs;
    this.size = docs.length;
    this.empty = docs.length === 0;
  }

  forEach(callback: (snapshot: PgDocumentSnapshot) => void): void {
    this.docs.forEach(callback);
  }
}

export class PgQuery {
  constructor(
    protected readonly db: PrismaHandle,
    readonly path: string,
    protected readonly filters: Filter[] = [],
    protected readonly orderings: Ordering[] = [],
    protected readonly maxResults?: number,
  ) {}

  withDb(db: PrismaHandle): PgQuery {
    return new PgQuery(db, this.path, this.filters, this.orderings, this.maxResults);
  }

  where(field: string, operator: Operator, value: unknown): PgQuery {
    return new PgQuery(this.db, this.path, [...this.filters, { field, operator, value }], this.orderings, this.maxResults);
  }

  orderBy(field: string, direction: 'asc' | 'desc' = 'asc'): PgQuery {
    return new PgQuery(this.db, this.path, this.filters, [...this.orderings, { field, direction }], this.maxResults);
  }

  limit(count: number): PgQuery {
    return new PgQuery(this.db, this.path, this.filters, this.orderings, count);
  }

  async get(): Promise<PgQuerySnapshot> {
    // Push the filters PostgreSQL can evaluate safely into the query. The
    // adapter still applies every filter below as a compatibility guard, but
    // avoiding full collection reads reduces rows transferred from Postgres
    // and the time each serverless invocation holds a pooler connection.
    const databaseFilters: Prisma.LegacyDocumentWhereInput[] = [];
    for (const filter of this.filters) {
      const path = filter.field.split('.');
      if (filter.operator === '=' || filter.operator === '==') {
        databaseFilters.push({ data: { path, equals: encode(filter.value) } });
      } else if (filter.operator === 'in' && Array.isArray(filter.value)) {
        databaseFilters.push(
          filter.value.length
            ? {
                OR: filter.value.map((value) => ({
                  data: { path, equals: encode(value) },
                })),
              }
            : { id: { in: [] } },
        );
      } else if (filter.operator === 'array-contains') {
        databaseFilters.push({
          data: { path, array_contains: encode(filter.value) },
        });
      } else if (
        filter.operator === 'array-contains-any' &&
        Array.isArray(filter.value)
      ) {
        databaseFilters.push(
          filter.value.length
            ? {
                OR: filter.value.map((value) => ({
                  data: { path, array_contains: encode(value) },
                })),
              }
            : { id: { in: [] } },
        );
      }
    }

    const where: Prisma.LegacyDocumentWhereInput = {
      collectionPath: this.path,
      ...(databaseFilters.length ? { AND: databaseFilters } : {}),
    };
    const canLimitInDatabase =
      this.maxResults !== undefined &&
      this.filters.length === 0 &&
      this.orderings.length === 0;
    const rows = await readWithRetry(this.db, () =>
      this.db.legacyDocument.findMany({
        where,
        ...(canLimitInDatabase ? { take: this.maxResults } : {}),
      }),
    );
    let docs = rows
      .map((row) => ({ row, data: decode(row.data) as Record<string, unknown> }))
      .filter(({ data }) => this.filters.every((filter) => matches(data, filter)));
    for (const ordering of [...this.orderings].reverse()) {
      docs = docs.filter(({ data }) => valueAt(data, ordering.field) !== undefined);
      docs.sort((left, right) => {
        const a = comparable(valueAt(left.data, ordering.field)) as any;
        const b = comparable(valueAt(right.data, ordering.field)) as any;
        const result = a < b ? -1 : a > b ? 1 : 0;
        return ordering.direction === 'asc' ? result : -result;
      });
    }
    if (this.maxResults !== undefined) docs = docs.slice(0, this.maxResults);
    return new PgQuerySnapshot(docs.map(({ row }) => new PgDocumentSnapshot(new PgDocumentReference(this.db, this.path, row.id.split('/').at(-1)!), row.data)));
  }
}

export class PgCollectionReference extends PgQuery {
  doc(id?: string): PgDocumentReference {
    return new PgDocumentReference(this.db, this.path, id ?? randomUUID());
  }

  async add(data: Record<string, unknown>): Promise<PgDocumentReference> {
    const ref = this.doc();
    await ref.create(data);
    return ref;
  }
}

export class PgDocumentReference {
  readonly id: string;
  readonly path: string;

  constructor(private readonly db: PrismaHandle, private readonly collectionPath: string, id: string) {
    this.id = id;
    this.path = `${collectionPath}/${id}`;
  }

  withDb(db: PrismaHandle): PgDocumentReference {
    return new PgDocumentReference(db, this.collectionPath, this.id);
  }

  collection(name: string): PgCollectionReference {
    return new PgCollectionReference(this.db, `${this.path}/${name}`);
  }

  async get(): Promise<PgDocumentSnapshot> {
    const row = await readWithRetry(this.db, () => this.db.legacyDocument.findUnique({ where: { id: this.path } }));
    return new PgDocumentSnapshot(this, row?.data);
  }

  async set(data: Record<string, unknown>, options?: { merge?: boolean }): Promise<void> {
    if (options?.merge) {
      const current = await this.get();
      if (current.exists) data = mergeData(current.data()!, data);
    }
    await this.db.legacyDocument.upsert({
      where: { id: this.path },
      create: { id: this.path, collectionPath: this.collectionPath, data: encode(data) },
      update: { data: encode(data) },
    });
  }

  async create(data: Record<string, unknown>): Promise<void> {
    await this.db.legacyDocument.create({
      data: { id: this.path, collectionPath: this.collectionPath, data: encode(data) },
    });
  }

  async update(data: Record<string, unknown>): Promise<void> {
    const current = await this.get();
    if (!current.exists) throw new Error(`Document does not exist: ${this.path}`);
    await this.db.legacyDocument.update({ where: { id: this.path }, data: { data: encode(mergeData(current.data()!, data)) } });
  }

  async delete(): Promise<void> {
    await this.db.legacyDocument.deleteMany({ where: { id: this.path } });
  }
}

class PgTransaction {
  private readonly writes: Write[] = [];
  constructor(private readonly db: PrismaHandle) {}

  get(target: PgDocumentReference | PgQuery): Promise<PgDocumentSnapshot | PgQuerySnapshot> {
    return target instanceof PgQuery ? target.withDb(this.db).get() : target.withDb(this.db).get();
  }

  set(ref: PgDocumentReference, data: Record<string, unknown>, options?: { merge?: boolean }): void {
    this.writes.push({ kind: 'set', ref, data, merge: options?.merge });
  }

  update(ref: PgDocumentReference, data: Record<string, unknown>): void {
    this.writes.push({ kind: 'update', ref, data });
  }

  create(ref: PgDocumentReference, data: Record<string, unknown>): void {
    this.writes.push({ kind: 'create', ref, data });
  }

  delete(ref: PgDocumentReference): void {
    this.writes.push({ kind: 'delete', ref });
  }

  async commit(): Promise<void> {
    if (this.db instanceof PrismaClient) {
      await this.db.$transaction(async (transaction) => this.applyWrites(transaction));
      return;
    }
    await this.applyWrites(this.db);
  }

  private async applyWrites(db: Prisma.TransactionClient): Promise<void> {
    for (const write of this.writes) {
      const ref = write.ref.withDb(db);
      if (write.kind === 'delete') await ref.delete();
      else if (write.kind === 'create') await ref.create(write.data!);
      else if (write.kind === 'update') await ref.update(write.data!);
      else await ref.set(write.data!, { merge: write.merge });
    }
  }
}

export class PostgresFirestoreAdapter {
  constructor(private readonly db: PrismaClient) {}

  collection(path: string): PgCollectionReference {
    return new PgCollectionReference(this.db, path);
  }

  batch(): PgTransaction {
    return new PgTransaction(this.db);
  }

  async runTransaction<T>(callback: (transaction: PgTransaction) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.db.$transaction(async (db) => {
          const transaction = new PgTransaction(db);
          const result = await callback(transaction);
          await transaction.commit();
          return result;
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      } catch (error) {
        const retryable = error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034';
        if (!retryable || attempt >= 4) throw error;
      }
    }
  }
}
