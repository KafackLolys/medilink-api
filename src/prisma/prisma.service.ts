import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { buildPrismaDatasourceUrl } from './prisma-connection';

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  constructor() {
    const datasourceUrl = buildPrismaDatasourceUrl(
      process.env.DATABASE_URL,
      {
        // Vercel creates multiple independent function instances. Keep each
        // instance to one DB connection; increase only after measuring pool
        // capacity and total concurrent instances.
        connectionLimit: Number(process.env.PRISMA_CONNECTION_LIMIT ?? 1),
      },
    );

    super(datasourceUrl ? { datasourceUrl } : {});
  }

  async onModuleInit(): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.$connect();
        return;
      } catch (error) {
        if (attempt >= 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1_000 * 2 ** attempt));
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
