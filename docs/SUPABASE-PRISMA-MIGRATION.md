# MediLink data architecture migration

## Target architecture

- **Supabase PostgreSQL + Prisma** are the only application data persistence layer.
- **Supabase Auth** remains the identity provider for user authentication.
- **Supabase Storage** remains the file storage provider.
- **Firebase Admin FCM + Novu** are retained strictly as push-delivery infrastructure.
- Firebase Authentication and Firestore are not part of the target architecture.

## Migration invariants

1. Do not remove or truncate `legacy_documents` until every collection has a verified relational destination and record counts/reconciliation checks pass.
2. Preserve user IDs from Supabase Auth when mapping users to the `users` table.
3. Keep FCM device tokens in `notification_devices`; never store application entities in Firebase.
4. Keep Novu subscriber/device synchronization and FCM delivery independent from application persistence.
5. Do not deploy a partially migrated set of services that reads some entities from relational tables and others from an unverified document store.
6. Every service migration must include unit tests for reads, writes, authorization, transactions, and error paths.

## Required service migration order

1. Users, profiles, roles and account status (Auth, admin guards, profile bootstrap).
2. Doctor and patient profiles, addresses, specialties, qualifications and service areas.
3. Medical needs, attachments, documents and proposals.
4. Appointments, availability and reviews.
5. Conversations, messages, unread counts and notification records.
6. Notification preferences and devices (PostgreSQL persistence; FCM/Novu delivery only).
7. Integration endpoints and operational settings.

## Connection management

Vercel/serverless runtime connections must use the Supabase Transaction Pooler endpoint (normally port 6543), not a per-function Session Pooler connection. Prisma is configured with a conservative per-instance `connection_limit=1`; PgBouncer compatibility is enabled for Supabase pooler URLs. Database migrations should use a separate direct or migration connection URL and must not run through the runtime transaction pooler.

The total number of Prisma connections is approximately the number of warm serverless instances multiplied by the per-instance connection limit. Keep the limit low and configure Vercel concurrency/pool capacity accordingly.

## FCM and Novu boundary

Firebase Admin is allowed only for:
- initializing the Firebase Admin app;
- sending FCM messages;
- managing FCM delivery responses.

Novu is allowed only for workflow orchestration and push subscriber/device synchronization. All device ownership, tokens, notification records, read states, retries and preferences remain in PostgreSQL through Prisma.

## Current status

This document defines the target and safe migration sequence. The compatibility adapter and `legacy_documents` are still present until the service-by-service migration and data reconciliation are completed. This branch must not be treated as the completed Firestore removal.
