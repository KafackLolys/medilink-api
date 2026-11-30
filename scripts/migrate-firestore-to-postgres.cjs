require('dotenv').config();

const {
  applicationDefault,
  cert,
  getApps,
  initializeApp,
} = require('firebase-admin/app');
const { FieldPath, getFirestore, Timestamp } = require('firebase-admin/firestore');
const { PrismaClient } = require('@prisma/client');

const ROOT_COLLECTIONS = [
  'users', 'patients', 'patientProfiles', 'doctorProfiles', 'appointments',
  'medicalNeeds', 'doctorProposals', 'addresses', 'cities', 'contactMessages',
  'conversations', 'doctorBlockedDates', 'doctorConsultationModes',
  'doctorQualifications', 'doctorServiceAreaSettings',
  'doctorSpecialties', 'doctorVerificationDocuments',
  'doctorWeeklyAvailabilities', 'districts', 'medicalConditions',
  'medicalDocuments', 'medicalNeeds', 'messages', 'notificationDevices',
  'notifications', 'patientConditions',
  'reviews', 'specialties',
];

function getCredential() {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n');
  if (projectId && clientEmail && privateKey) {
    return cert({ projectId, clientEmail, privateKey });
  }
  return applicationDefault();
}

function serialize(value) {
  if (value instanceof Date) return { __medilinkDate: value.toISOString() };
  if (value instanceof Timestamp) {
    return { __medilinkDate: value.toDate().toISOString() };
  }
  if (Array.isArray(value)) return value.map(serialize);
  if (value && typeof value === 'object') {
    if (typeof value.path === 'string' && value.firestore) {
      return { __medilinkDocumentPath: value.path };
    }
    if (typeof value.toDate === 'function') {
      return { __medilinkDate: value.toDate().toISOString() };
    }
    if (typeof value.latitude === 'number' && typeof value.longitude === 'number') {
      return { latitude: value.latitude, longitude: value.longitude };
    }
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, serialize(item)]),
    );
  }
  return value ?? null;
}

async function main() {
  const firebaseApp =
    getApps()[0] ??
    initializeApp({ credential: getCredential(), projectId: process.env.FIREBASE_PROJECT_ID });
  const firestore = getFirestore(firebaseApp);
  const prisma = new PrismaClient();
  const resume = process.argv.includes('--resume');
  let count = 0;

  try {
    let connectionError;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await prisma.$connect();
        connectionError = undefined;
        break;
      } catch (error) {
        connectionError = error;
        if (attempt < 3) {
          await new Promise((resolve) => setTimeout(resolve, 5_000 * (attempt + 1)));
        }
      }
    }
    if (connectionError) throw connectionError;
    const existing = await prisma.legacyDocument.count();
    if (existing > 0 && !resume) {
      throw new Error(
        `PostgreSQL already contains ${existing} compatibility documents. Review the target database, then rerun with --resume to upsert matching Firestore paths.`,
      );
    }

    async function copyCollection(collection) {
      console.log(`Reading Firestore collection ${collection.path}`);
      try {
        let cursor;
        while (true) {
          let query = collection.orderBy(FieldPath.documentId()).limit(200);
          if (cursor) query = query.startAfter(cursor);
          const snapshot = await query.get();
          if (snapshot.empty) break;

          const records = snapshot.docs.map((document) => ({
            id: document.ref.path,
            collectionPath: document.ref.parent.path,
            data: serialize(document.data()),
          }));
          const inserted = await prisma.legacyDocument.createMany({
            data: records,
            skipDuplicates: true,
          });
          count += inserted.count;
          cursor = snapshot.docs.at(-1);

          if (collection.path === 'conversations') {
            for (const document of snapshot.docs) {
              await copyCollection(document.ref.collection('messages'));
            }
          }
          if (snapshot.size < 200) break;
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'unknown Firestore error';
        throw new Error(`Could not migrate collection '${collection.path}': ${reason}`);
      }
    }

    for (const name of ROOT_COLLECTIONS) {
      await copyCollection(firestore.collection(name));
    }
    console.log(`Migrated ${count} Firestore documents into PostgreSQL.`);
  } finally {
    await prisma.$disconnect();
    await firebaseApp.delete();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'Firestore migration failed.');
  process.exitCode = 1;
});
