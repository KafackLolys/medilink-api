import { Injectable } from '@nestjs/common';
import {
  type App,
  applicationDefault,
  cert,
  getApps,
  initializeApp,
} from 'firebase-admin/app';
import type { Firestore } from 'firebase-admin/firestore';
import { getMessaging, type Messaging } from 'firebase-admin/messaging';
import { PrismaService } from '../prisma/prisma.service';
import { PostgresFirestoreAdapter } from './postgres-firestore.adapter';

@Injectable()
export class FirebaseService {
  private readonly db: Firestore;
  private readonly messaging: Messaging;
  private readonly app: App;

  constructor(private readonly prisma: PrismaService) {
    this.app =
      getApps()[0] ?? initializeApp({ credential: this.getCredential() });

    this.db = new PostgresFirestoreAdapter(this.prisma) as unknown as Firestore;
    this.messaging = getMessaging(this.app);
  }

  private getCredential() {
    const projectId = process.env.FIREBASE_PROJECT_ID;
    const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
    const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n');
    const hasPartialConfiguration = Boolean(
      projectId || clientEmail || privateKey,
    );

    if (hasPartialConfiguration && !(projectId && clientEmail && privateKey)) {
      throw new Error(
        'Firebase service account configuration is incomplete. Set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY, or configure Google Application Default Credentials.',
      );
    }

    if (projectId && clientEmail && privateKey) {
      return cert({ projectId, clientEmail, privateKey });
    }

    return applicationDefault();
  }

  getFirestore(): Firestore {
    // Kept as a Firestore-shaped compatibility interface for existing REST services;
    // all document reads and writes now go through Prisma into PostgreSQL.
    return this.db;
  }

  getMessaging(): Messaging {
    return this.messaging;
  }
}
