# Notification outbox

Business services continue to call `NotificationsService.publish()` only after persisting the business action. The method now writes a durable Firestore job to `notificationOutbox` and returns without waiting for Novu or FCM.

## Delivery

- `NotificationOutboxService` polls pending jobs and claims each job with a transaction and a short lease.
- The job is marked sent after delivery processing; failures are rescheduled with exponential backoff.
- Jobs survive API process restarts because their state is stored in Firestore.
- Message notifications use a stable idempotency key derived from the persisted message ID.
- The notification document ID is stable for the job, preventing duplicate in-app records on retries.
- Novu remains the primary provider for registered Flutter devices; Firebase fallback and direct FCM delivery preserve existing web/mobile behavior.
- Existing Socket.IO message/read events remain independent of push delivery.

## Delivery semantics

The outbox provides durable at-least-once processing. A process can fail after a provider accepted a push but before the job is marked sent, so an external push may be repeated in that narrow failure window. Provider-side idempotency should be enabled where supported.

No unauthenticated endpoint is introduced for clients to choose recipients or forge business notifications. Do not expose Novu API keys or Firebase Admin credentials to either frontend.

## Hosting requirement

The polling worker is intended to run inside an always-on NestJS process. Do not rely on an in-process interval in a serverless function platform, where instances may be frozen between requests. If the API is deployed as serverless, move `processPending()` behind a protected scheduled invocation (for example, the platform's cron facility) or run a dedicated always-on worker process against the same Firestore outbox.
