require('dotenv').config();

const { PrismaClient } = require('@prisma/client');
const { createHash } = require('node:crypto');

const prisma = new PrismaClient();
const now = new Date();
const past = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
const future = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);

const testAccounts = {
  patient: 'lolyskafack@gmail.com',
  doctor: 'lolys@mail123.tech',
  admin: 'vif-singe-kztwh7@mail123.tech',
};

function encodeDates(value) {
  if (value instanceof Date) return { __medilinkDate: value.toISOString() };
  if (Array.isArray(value)) return value.map(encodeDates);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, encodeDates(item)]),
    );
  }
  return value;
}

async function putDocument(collectionPath, id, data) {
  const documentId = `${collectionPath}/${id}`;
  const encoded = encodeDates(data);
  await prisma.legacyDocument.upsert({
    where: { id: documentId },
    create: { id: documentId, collectionPath, data: encoded },
    update: { collectionPath, data: encoded, updatedAt: now },
  });
}

async function findAccount(email, expectedRole) {
  const documents = await prisma.legacyDocument.findMany({
    where: { collectionPath: 'users' },
  });
  const matches = documents.filter(
    (document) => String(document.data?.email ?? '').toLowerCase() === email,
  );
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one existing ${expectedRole} test account; found ${matches.length}.`,
    );
  }
  const document = matches[0];
  const uid = String(document.data.id || document.id.slice('users/'.length));
  if (!uid || uid.includes('/')) throw new Error(`Invalid ${expectedRole} account id.`);
  if (document.data.role !== expectedRole) {
    throw new Error(`The configured ${expectedRole} account has an unexpected role.`);
  }
  return { uid, user: document.data };
}

async function seedUser(account, role, defaults) {
  const user = {
    ...account.user,
    ...defaults,
    id: account.uid,
    email: account.user.email,
    role,
    status: 'active',
    emailVerified: true,
    updatedAt: now,
  };
  await putDocument('users', account.uid, user);
  const normalizedByEmail = await prisma.user.findUnique({ where: { email: user.email } });
  if (normalizedByEmail && normalizedByEmail.id !== account.uid) {
    throw new Error(`Normalized user id mismatch for the ${role} test account.`);
  }
  await prisma.user.upsert({
    where: { id: account.uid },
    create: {
      id: account.uid,
      firstName: user.firstName,
      lastName: user.lastName,
      role,
      status: 'active',
      email: user.email,
      phone: user.phone ?? null,
      specialty: user.specialty ?? null,
      registrationNumber: user.registrationNumber ?? null,
      emailVerified: true,
      phoneVerified: Boolean(user.phoneVerified),
      lastLoginAt: null,
      createdAt: now,
      updatedAt: now,
    },
    update: {
      firstName: user.firstName,
      lastName: user.lastName,
      role,
      status: 'active',
      email: user.email,
      phone: user.phone ?? null,
      specialty: user.specialty ?? null,
      registrationNumber: user.registrationNumber ?? null,
      emailVerified: true,
      phoneVerified: Boolean(user.phoneVerified),
      updatedAt: now,
    },
  });
  return user;
}

async function main() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Test data seeding is disabled when NODE_ENV=production.');
  }
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required.');
  }

  const [patientAccount, doctorAccount, adminAccount] = await Promise.all([
    findAccount(testAccounts.patient, 'patient'),
    findAccount(testAccounts.doctor, 'doctor'),
    findAccount(testAccounts.admin, 'admin'),
  ]);

  const patientId = patientAccount.uid;
  const doctorId = doctorAccount.uid;
  const adminId = adminAccount.uid;
  const existingDoctorProfiles = await prisma.legacyDocument.findMany({
    where: { collectionPath: 'doctorProfiles' },
  });
  const existingDoctorProfile = existingDoctorProfiles.find(
    (document) => document.data?.userId === doctorId,
  );
  const doctorProfileId = existingDoctorProfile
    ? existingDoctorProfile.id.slice('doctorProfiles/'.length)
    : doctorId;
  const needWithProposalId = 'seed-need-with-proposal';
  const openNeedId = 'seed-open-need';
  const acceptedProposalId = 'seed-accepted-proposal';
  const pendingProposalId = 'seed-pending-proposal';
  const completedAppointmentId = 'seed-completed-appointment';
  const upcomingAppointmentId = 'seed-upcoming-appointment';
  const conditionId = 'seed-asthma-condition';
  const conditionLinkId = 'seed-patient-condition';
  const conversationId = createHash('sha256')
    .update(`${patientId}:${doctorProfileId}`)
    .digest('hex');

  const patientUser = await seedUser(patientAccount, 'patient', {
    firstName: patientAccount.user.firstName || 'Amina',
    lastName: patientAccount.user.lastName || 'Test',
    phone: patientAccount.user.phone || '+237600000001',
    specialty: null,
    registrationNumber: null,
  });
  const doctorUser = await seedUser(doctorAccount, 'doctor', {
    firstName: doctorAccount.user.firstName || 'David',
    lastName: doctorAccount.user.lastName || 'Test',
    phone: doctorAccount.user.phone || '+237600000002',
    specialty: doctorAccount.user.specialty || 'Médecine générale',
    registrationNumber: doctorAccount.user.registrationNumber || 'TEST-MED-001',
  });
  await seedUser(adminAccount, 'admin', {
    firstName: adminAccount.user.firstName || 'Admin',
    lastName: adminAccount.user.lastName || 'Test',
    phone: adminAccount.user.phone ?? null,
    specialty: null,
    registrationNumber: null,
  });

  const patientProfile = {
    id: patientId,
    userId: patientId,
    fullName: `${patientUser.firstName} ${patientUser.lastName}`,
    dateOfBirth: new Date('1994-05-18T00:00:00.000Z'),
    gender: 'female',
    bloodType: 'o_positive',
    primaryAddressId: null,
    emergencyContactName: 'Contact de test',
    emergencyContactPhone: '+237600000003',
    createdAt: now,
    updatedAt: now,
  };
  await putDocument('patients', patientId, patientProfile);
  await putDocument('patientProfiles', patientId, patientProfile);
  await prisma.patientProfile.upsert({
    where: { userId: patientId },
    create: patientProfile,
    update: {
      fullName: patientProfile.fullName,
      dateOfBirth: patientProfile.dateOfBirth,
      gender: patientProfile.gender,
      bloodType: patientProfile.bloodType,
      primaryAddressId: null,
      emergencyContactName: patientProfile.emergencyContactName,
      emergencyContactPhone: patientProfile.emergencyContactPhone,
      updatedAt: now,
    },
  });

  const doctorProfile = {
    id: doctorProfileId,
    userId: doctorId,
    fullName: `Dr ${doctorUser.firstName} ${doctorUser.lastName}`,
    registrationNumber: doctorUser.registrationNumber,
    bio: 'Profil médecin de test vérifié pour parcourir les demandes, propositions, rendez-vous et messages.',
    yearsOfExperience: 8,
    consultationFee: 15000,
    currency: 'XAF',
    defaultAppointmentDurationMinutes: 30,
    professionalAddress: 'Akwa, Douala',
    verificationStatus: 'verified',
    verifiedAt: now,
    createdAt: now,
    updatedAt: now,
  };
  await putDocument('doctorProfiles', doctorProfileId, doctorProfile);
  await prisma.doctorProfile.upsert({
    where: { userId: doctorId },
    create: doctorProfile,
    update: {
      fullName: doctorProfile.fullName,
      registrationNumber: doctorProfile.registrationNumber,
      bio: doctorProfile.bio,
      yearsOfExperience: doctorProfile.yearsOfExperience,
      consultationFee: doctorProfile.consultationFee,
      currency: doctorProfile.currency,
      defaultAppointmentDurationMinutes: doctorProfile.defaultAppointmentDurationMinutes,
      professionalAddress: doctorProfile.professionalAddress,
      verificationStatus: doctorProfile.verificationStatus,
      verifiedAt: doctorProfile.verifiedAt,
      updatedAt: now,
    },
  });

  const needs = [
    {
      id: needWithProposalId,
      ownerUserId: patientId,
      patientProfileId: patientId,
      specialtyId: null,
      specialty: 'Médecine générale',
      city: 'Douala',
      district: 'Akwa',
      title: 'Consultation de suivi (donnée de test)',
      description: 'Besoin de test pour vérifier les propositions, le détail et la messagerie entre patient et médecin.',
      symptoms: ['suivi médical'],
      durationDescription: 'Depuis quelques jours',
      priority: 'routine',
      consultationMode: 'teleconsultation',
      status: 'proposals_received',
      availableFrom: future,
      privateAddress: null,
      attachments: [],
      publishedAt: past,
      consentAt: past,
      createdAt: past,
      updatedAt: now,
    },
    {
      id: openNeedId,
      ownerUserId: patientId,
      patientProfileId: patientId,
      specialtyId: null,
      specialty: 'Médecine générale',
      city: 'Douala',
      district: 'Bonanjo',
      title: 'Demande ouverte de test',
      description: 'Demande publiée sans proposition pour tester la recherche et les filtres médecin.',
      symptoms: ['consultation de routine'],
      durationDescription: null,
      priority: 'urgent',
      consultationMode: 'home',
      status: 'awaiting_proposals',
      availableFrom: future,
      privateAddress: null,
      attachments: [],
      publishedAt: now,
      consentAt: now,
      createdAt: now,
      updatedAt: now,
    },
  ];
  for (const need of needs) {
    await putDocument('medicalNeeds', need.id, need);
    const { attachments: _attachments, ...normalizedNeed } = need;
    await prisma.medicalNeed.upsert({
      where: { id: need.id },
      create: normalizedNeed,
      update: normalizedNeed,
    });
  }

  const proposals = [
    {
      id: acceptedProposalId,
      needId: needWithProposalId,
      doctorProfileId,
      status: 'accepted',
      message: 'Je peux vous recevoir pour cette consultation de test.',
      proposedAt: past,
      proposedAppointmentAt: past,
      consultationMode: 'teleconsultation',
      fee: 15000,
      currency: 'XAF',
      patientResponse: 'Proposition acceptée pour les tests.',
      respondedAt: past,
      expiresAt: null,
      createdAt: past,
      updatedAt: past,
    },
    {
      id: pendingProposalId,
      needId: openNeedId,
      doctorProfileId,
      status: 'sent',
      message: 'Proposition de test en attente de réponse du patient.',
      proposedAt: now,
      proposedAppointmentAt: future,
      consultationMode: 'home',
      fee: 18000,
      currency: 'XAF',
      patientResponse: null,
      respondedAt: null,
      expiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
      createdAt: now,
      updatedAt: now,
    },
  ];
  for (const proposal of proposals) {
    await putDocument('doctorProposals', proposal.id, proposal);
    await prisma.doctorProposal.upsert({
      where: { id: proposal.id },
      create: proposal,
      update: proposal,
    });
  }

  const appointments = [
    {
      id: completedAppointmentId,
      patientProfileId: patientId,
      doctorProfileId,
      needId: needWithProposalId,
      proposalId: acceptedProposalId,
      status: 'completed',
      consultationMode: 'teleconsultation',
      scheduledAt: past,
      durationMinutes: 30,
      fee: 15000,
      currency: 'XAF',
      addressId: null,
      cancellationReason: null,
      completedAt: past,
      reason: 'Rendez-vous terminé (test)',
      createdAt: past,
      updatedAt: past,
    },
    {
      id: upcomingAppointmentId,
      patientProfileId: patientId,
      doctorProfileId,
      needId: null,
      proposalId: null,
      status: 'confirmed',
      consultationMode: 'home',
      scheduledAt: future,
      durationMinutes: 30,
      fee: 18000,
      currency: 'XAF',
      addressId: null,
      cancellationReason: null,
      completedAt: null,
      reason: 'Rendez-vous à venir (test)',
      createdAt: now,
      updatedAt: now,
    },
  ];
  for (const appointment of appointments) {
    await putDocument('appointments', appointment.id, appointment);
    await prisma.appointment.upsert({
      where: { id: appointment.id },
      create: appointment,
      update: appointment,
    });
  }

  const review = {
    id: completedAppointmentId,
    appointmentId: completedAppointmentId,
    patientProfileId: patientId,
    doctorProfileId,
    rating: 5,
    comment: 'Avis de test pour valider l’historique et les notes reçues.',
    createdAt: past,
    updatedAt: past,
  };
  await putDocument('reviews', review.id, review);
  await prisma.review.upsert({
    where: { appointmentId: review.appointmentId },
    create: review,
    update: review,
  });

  await putDocument('cities', 'seed-douala', {
    id: 'seed-douala', name: 'Douala', countryCode: 'CM', createdAt: now, updatedAt: now,
  });
  await putDocument('districts', 'seed-akwa', {
    id: 'seed-akwa', cityId: 'seed-douala', name: 'Akwa',
    centerLatitude: 4.0511, centerLongitude: 9.7679, createdAt: now, updatedAt: now,
  });
  await putDocument('districts', 'seed-bonanjo', {
    id: 'seed-bonanjo', cityId: 'seed-douala', name: 'Bonanjo',
    centerLatitude: 4.0435, centerLongitude: 9.6900, createdAt: now, updatedAt: now,
  });
  await putDocument('doctorServiceAreaSettings', doctorId, {
    ownerUserId: doctorId, city: 'Douala', districts: ['Akwa', 'Bonanjo'],
    radiusKm: 10, maxDistanceKm: 25, updatedAt: now,
  });
  for (const mode of ['home', 'teleconsultation']) {
    const id = `seed-${doctorProfileId}-${mode}`;
    const data = { id, doctorProfileId, mode, createdAt: now, updatedAt: now };
    await putDocument('doctorConsultationModes', id, data);
    await prisma.doctorConsultationMode.upsert({
      where: { doctorProfileId_mode: { doctorProfileId, mode } },
      create: { doctorProfileId, mode },
      update: { mode },
    });
  }
  const weekdays = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
  for (const [index, weekday] of weekdays.entries()) {
    const id = `seed-${doctorProfileId}-${weekday}`;
    const data = {
      id, doctorProfileId, weekday,
      isAvailable: index < 5, startTime: '08:00', endTime: '17:00',
      createdAt: now, updatedAt: now,
    };
    await putDocument('doctorWeeklyAvailabilities', id, data);
    await prisma.doctorWeeklyAvailability.upsert({ where: { id }, create: data, update: data });
  }
  const blockedDate = {
    id: `seed-${doctorProfileId}-blocked-date`, doctorProfileId,
    date: new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000),
    reason: 'Indisponibilité de test', createdAt: now, updatedAt: now,
  };
  await putDocument('doctorBlockedDates', blockedDate.id, blockedDate);
  await prisma.doctorBlockedDate.upsert({
    where: { id: blockedDate.id }, create: blockedDate, update: blockedDate,
  });

  const condition = {
    id: conditionId, name: 'Asthme (test)', description: 'Condition médicale de démonstration.',
    createdAt: now, updatedAt: now,
  };
  await putDocument('medicalConditions', condition.id, condition);
  await prisma.medicalCondition.upsert({
    where: { name: condition.name }, create: condition, update: { description: condition.description },
  });
  const patientCondition = {
    id: conditionLinkId, patientProfileId: patientId, medicalConditionId: condition.id,
    status: 'controlled', diagnosedAt: past, notes: 'Note de test uniquement.',
    createdAt: now, updatedAt: now,
  };
  await putDocument('patientConditions', patientCondition.id, patientCondition);
  const storedCondition = await prisma.medicalCondition.findUnique({ where: { name: condition.name } });
  await prisma.patientCondition.upsert({
    where: { patientProfileId_medicalConditionId: { patientProfileId: patientId, medicalConditionId: storedCondition.id } },
    create: { ...patientCondition, medicalConditionId: storedCondition.id },
    update: { status: patientCondition.status, diagnosedAt: past, notes: patientCondition.notes, updatedAt: now },
  });

  const testDocument = {
    id: 'seed-patient-document', ownerUserId: patientId, type: 'medical_report',
    title: 'Document médical de démonstration', fileName: 'document-test.pdf',
    storageKey: '', mimeType: 'application/pdf', sizeBytes: 128, uploadedAt: past,
    createdAt: past, updatedAt: past,
  };
  await putDocument('medicalDocuments', testDocument.id, testDocument);
  const doctorTestDocument = {
    ...testDocument, id: 'seed-doctor-license', ownerUserId: doctorId,
    type: 'medical_license', title: 'Justificatif professionnel de démonstration',
    fileName: 'licence-test.pdf',
  };
  await putDocument('medicalDocuments', doctorTestDocument.id, doctorTestDocument);
  await putDocument('doctorVerificationDocuments', 'seed-doctor-verification', {
    id: 'seed-doctor-verification', doctorProfileId,
    documentId: doctorTestDocument.id, status: 'approved', reviewedAt: now,
    reviewerUserId: adminId, rejectionReason: null, createdAt: now, updatedAt: now,
  });

  const notifications = [
    { id: 'seed-notification-patient', userId: patientId, type: 'proposal_received', title: 'Nouvelle proposition', body: 'Un médecin a répondu à votre demande de test.', targetUrl: '/patient/besoins', readAt: null },
    { id: 'seed-notification-doctor', userId: doctorId, type: 'relevant_need', title: 'Nouveau besoin à proximité', body: 'Une demande de test est disponible à Douala.', targetUrl: '/medecin/besoins', readAt: null },
    { id: 'seed-notification-admin', userId: adminId, type: 'system', title: 'Données de test prêtes', body: 'Le jeu de données MediLink a été chargé.', targetUrl: '/admin', readAt: null },
  ];
  for (const notification of notifications) {
    const data = { ...notification, createdAt: now, updatedAt: now };
    await putDocument('notifications', notification.id, data);
    await prisma.notification.upsert({ where: { id: notification.id }, create: data, update: data });
  }

  const messageCollection = `conversations/${conversationId}/messages`;
  const message = {
    id: 'seed-message-first', conversationId,
    senderUserId: patientId, receiverUserId: doctorId,
    body: 'Bonjour docteur, ce message sert à vérifier la messagerie de test.',
    sentAt: now, readAt: null,
  };
  await putDocument(messageCollection, message.id, message);
  await prisma.conversation.upsert({
    where: { id: conversationId },
    create: { id: conversationId, patientProfileId: patientId, doctorProfileId, needId: needWithProposalId, lastMessageAt: now },
    update: { needId: needWithProposalId, lastMessageAt: now, updatedAt: now },
  });
  await prisma.message.upsert({
    where: { id: message.id }, create: message, update: message,
  });

  console.log('Test data seeded successfully.');
  console.log(JSON.stringify({
    accounts: Object.keys(testAccounts),
    doctorVerification: doctorProfile.verificationStatus,
    needs: needs.length,
    proposals: proposals.length,
    appointments: appointments.length,
    messages: 1,
    notifications: notifications.length,
  }));
}

main()
  .catch((error) => {
    console.error(`Test data seed failed: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
