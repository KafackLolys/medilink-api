import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { FirebaseService } from '../firebase/firebase.service';
import { NotificationsService, type PublishNotification } from './notifications.service';

/**
 * Firestore-backed outbox worker. Jobs are committed before the HTTP action
 * returns; pending jobs survive API restarts and are retried with backoff.
 */
@Injectable()
export class NotificationOutboxService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NotificationOutboxService.name);
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    private readonly firebase: FirebaseService,
    private readonly notifications: NotificationsService,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.processPending(), 2_000);
    this.timer.unref?.();
    void this.processPending();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async processPending(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const firestore = this.firebase.getFirestore();
      const [pendingSnapshot, processingSnapshot] = await Promise.all([
        firestore.collection('notificationOutbox').where('status', '==', 'pending').limit(100).get(),
        firestore.collection('notificationOutbox').where('status', '==', 'processing').limit(100).get(),
      ]);
      const now = Date.now();
      const candidates = [...pendingSnapshot.docs, ...processingSnapshot.docs]
        .filter((doc) => {
          const data = doc.data();
          const due = data.nextAttemptAt?.toDate?.()?.getTime?.() ?? 0;
          const lease = data.leaseUntil?.toDate?.()?.getTime?.() ?? 0;
          return (data.status === 'pending' && due <= now) ||
            (data.status === 'processing' && lease <= now);
        })
        .slice(0, 10);

      for (const candidate of candidates) {
        const claimed = await firestore.runTransaction(async (transaction) => {
          const fresh = await transaction.get(candidate.ref);
          if (!fresh.exists) return null;
          const data = fresh.data()!;
          const due = data.nextAttemptAt?.toDate?.()?.getTime?.() ?? 0;
          const lease = data.leaseUntil?.toDate?.()?.getTime?.() ?? 0;
          if (!((data.status === 'pending' && due <= Date.now()) ||
            (data.status === 'processing' && lease <= Date.now()))) return null;
          transaction.update(candidate.ref, {
            status: 'processing',
            leaseUntil: new Date(Date.now() + 60_000),
            updatedAt: new Date(),
          });
          return data;
        });
        if (!claimed || !claimed.notification) continue;

        try {
          await this.notifications.deliver(
            claimed.notification as PublishNotification,
            candidate.id,
          );
          await candidate.ref.update({
            status: 'sent',
            sentAt: new Date(),
            leaseUntil: null,
            updatedAt: new Date(),
          });
        } catch (error) {
          const attempts = Number(claimed.attempts ?? 0) + 1;
          const delay = Math.min(60_000 * 2 ** Math.min(attempts - 1, 6), 3_600_000);
          await candidate.ref.update({
            status: 'pending',
            attempts,
            nextAttemptAt: new Date(Date.now() + delay),
            leaseUntil: null,
            lastError: error instanceof Error ? error.message.slice(0, 1000) : 'Unknown delivery error',
            updatedAt: new Date(),
          });
          this.logger.error(
            `Notification job ${candidate.id} failed (attempt ${attempts}); retry scheduled`,
            error instanceof Error ? error.stack : undefined,
          );
        }
      }
    } catch (error) {
      this.logger.error(
        'Unable to process notification outbox',
        error instanceof Error ? error.stack : undefined,
      );
    } finally {
      this.running = false;
    }
  }
}
