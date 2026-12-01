import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { AuthenticatedSupabaseUser } from '../auth/authenticated-request.interface';
import { Timestamp } from 'firebase-admin/firestore';
import { createHash, randomUUID } from 'node:crypto';
import {
  AccountRole,
  DoctorVerificationStatus,
  NotificationType,
  ProposalStatus,
  type Appointment,
  type PatientProfile,
  type DoctorProfile,
  type DoctorProposal,
  type MedicalNeed,
  type User,
} from '../interfaces/database';
import { FirebaseService } from '../firebase/firebase.service';
import { NotificationsService } from '../notifications/notifications.service';

const ACTIVE_PROPOSAL_STATUSES = new Set([
  ProposalStatus.SENT,
  ProposalStatus.PENDING,
  ProposalStatus.ACCEPTED,
]);

interface ConversationContext {
  id: string;
  doctorProfileId: string;
  doctorUserId: string;
  patientUserId: string;
  peerName: string;
  requestId: string;
  requestTitle: string;
  interactionAt: Date;
}

export interface ConversationListItem {
  id: string;
  peerUserId: string;
  peerName: string;
  requestId: string;
  requestTitle: string;
  preview: string;
  lastMessageAt: string | null;
  unreadCount: number;
}

export interface MessageItem {
  id: string;
  senderUserId: string;
  body: string;
  sentAt: string;
  readAt: string | null;
  clientMessageId?: string;
}

function asDate(value: unknown): Date | null {
  if (value instanceof Date) return value;
  if (value instanceof Timestamp) return value.toDate();
  return null;
}

function conversationId(
  patientUserId: string,
  doctorProfileId: string,
): string {
  return createHash('sha256')
    .update(`${patientUserId}:${doctorProfileId}`)
    .digest('hex');
}

function userName(user: User): string {
  return (
    [user.firstName, user.lastName].filter(Boolean).join(' ').trim() ||
    'Utilisateur'
  );
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const index = nextIndex++;
        if (index >= items.length) return;
        results[index] = await mapper(items[index], index);
      }
    }),
  );
  return results;
}

@Injectable()
export class MessagesService {
  private readonly logger = new Logger(MessagesService.name);

  constructor(
    private readonly firebase: FirebaseService,
    private readonly notifications: NotificationsService,
  ) {}

  async listConversations(
    firebaseUser: AuthenticatedSupabaseUser,
  ): Promise<{ items: ConversationListItem[] }> {
    const contexts = await this.findConversationContexts(firebaseUser.uid);
    const firestore = this.firebase.getFirestore();
    const items = await Promise.all(
      contexts.map(async (context) => {
        const messages = firestore
          .collection('conversations')
          .doc(context.id)
          .collection('messages');
        const [lastMessageSnapshot, receivedMessages] = await Promise.all([
          messages.orderBy('sentAt', 'desc').limit(1).get(),
          messages.where('receiverUserId', '==', firebaseUser.uid).get(),
        ]);
        const unreadCount = receivedMessages.docs.filter(
          (document) => !document.data().readAt,
        ).length;
        const lastMessage = lastMessageSnapshot.docs[0]?.data();
        const lastMessageAt = asDate(lastMessage?.sentAt);
        return {
          id: context.id,
          peerUserId:
            context.doctorUserId === firebaseUser.uid
              ? context.patientUserId
              : context.doctorUserId,
          peerName: context.peerName,
          requestId: context.requestId,
          requestTitle: context.requestTitle,
          preview:
            typeof lastMessage?.body === 'string' ? lastMessage.body : '',
          lastMessageAt: lastMessageAt?.toISOString() ?? null,
          unreadCount,
          interactionAt: context.interactionAt,
        };
      }),
    );

    return {
      items: items
        .sort((left, right) => {
          const leftTime = left.lastMessageAt
            ? new Date(left.lastMessageAt).getTime()
            : left.interactionAt.getTime();
          const rightTime = right.lastMessageAt
            ? new Date(right.lastMessageAt).getTime()
            : right.interactionAt.getTime();
          return rightTime - leftTime;
        })
        .map(({ interactionAt: _interactionAt, ...item }) => item),
    };
  }

  async listMessages(
    firebaseUser: AuthenticatedSupabaseUser,
    id: string,
  ): Promise<{ items: MessageItem[] }> {
    const context = await this.getConversationContext(firebaseUser.uid, id);
    const messages = this.firebase
      .getFirestore()
      .collection('conversations')
      .doc(context.id)
      .collection('messages');
    const [snapshot, receivedMessages] = await Promise.all([
      messages.orderBy('sentAt', 'desc').limit(100).get(),
      messages.where('receiverUserId', '==', firebaseUser.uid).get(),
    ]);
    const unreadMessages = receivedMessages.docs.filter(
      (document) => !document.data().readAt,
    );

    const now = new Date();
    for (let offset = 0; offset < unreadMessages.length; offset += 450) {
      const batch = this.firebase.getFirestore().batch();
      for (const document of unreadMessages.slice(offset, offset + 450)) {
        batch.update(document.ref, { readAt: now });
      }
      await batch.commit();
    }

    const notificationSnapshot = await this.firebase
      .getFirestore()
      .collection('notifications')
      .where('conversationId', '==', context.id)
      .get();
    const unreadNotifications = notificationSnapshot.docs.filter(
      (document) =>
        document.data().userId === firebaseUser.uid && !document.data().readAt,
    );
    for (
      let offset = 0;
      offset < unreadNotifications.length;
      offset += 450
    ) {
      const batch = this.firebase.getFirestore().batch();
      for (const document of unreadNotifications.slice(offset, offset + 450)) {
        batch.update(document.ref, { readAt: now, updatedAt: now });
      }
      await batch.commit();
    }

    const items = snapshot.docs
      .reverse()
      .map((document): MessageItem | null => {
        const data = document.data();
        const sentAt = asDate(data.sentAt);
        if (!sentAt || typeof data.body !== 'string') {
          this.logger.warn(`Ignoring malformed message ${document.id}`);
          return null;
        }
        return {
          id: document.id,
          senderUserId: String(data.senderUserId ?? ''),
          body: data.body,
          clientMessageId: typeof data.clientMessageId === 'string' ? data.clientMessageId : undefined,
          sentAt: sentAt.toISOString(),
          readAt: asDate(data.readAt)?.toISOString() ?? null,
        } satisfies MessageItem;
      })
      .filter((item: MessageItem | null): item is MessageItem => item !== null);
    return { items };
  }

  async sendMessage(
    firebaseUser: AuthenticatedSupabaseUser,
    id: string,
    rawBody: unknown,
    clientMessageId?: unknown,
  ): Promise<MessageItem> {
    if (
      typeof rawBody !== 'string' ||
      !rawBody.trim() ||
      rawBody.trim().length > 4000
    ) {
      throw new BadRequestException(
        'Message body must contain 1 to 4000 characters',
      );
    }
    const context = await this.getConversationContext(firebaseUser.uid, id);
    const isDoctor = context.doctorUserId === firebaseUser.uid;
    const recipientUserId = isDoctor
      ? context.patientUserId
      : context.doctorUserId;
    const requestMessageId =
      clientMessageId === undefined || clientMessageId === null
        ? randomUUID()
        : typeof clientMessageId === 'string' &&
            /^[A-Za-z0-9_-]{16,128}$/.test(clientMessageId)
          ? clientMessageId
          : (() => {
              throw new BadRequestException('clientMessageId invalide');
            })();

    const now = new Date();
    // Même utilisateur + conversation + identifiant client = même document.
    // Un timeout suivi d'un retry ne peut donc pas créer un second message.
    const messageId = createHash('sha256')
      .update(`${firebaseUser.uid}:${context.id}:${requestMessageId}`)
      .digest('hex');
    const firestore = this.firebase.getFirestore();
    const conversationRef = firestore.collection('conversations').doc(context.id);
    const messageRef = conversationRef.collection('messages').doc(messageId);
    const message: MessageItem = {
      id: messageId,
      senderUserId: firebaseUser.uid,
      body: rawBody.trim(),
      sentAt: now.toISOString(),
      readAt: null,
    };
    const persistedResult = await firestore.runTransaction(async (transaction) => {
      const existing = await transaction.get(messageRef);
      if (existing.exists) {
        const data = existing.data()!;
        if (data.senderUserId !== firebaseUser.uid || data.body !== message.body) {
          throw new ConflictException('Cet identifiant de message est déjà utilisé.');
        }
        const sentAt = data.sentAt instanceof Date
          ? data.sentAt
          : data.sentAt?.toDate?.() ?? new Date(data.sentAt);
        return {
          message: {
            id: existing.id,
            senderUserId: String(data.senderUserId),
            body: String(data.body),
            sentAt: sentAt.toISOString(),
            readAt: data.readAt?.toDate?.()?.toISOString?.() ?? null,
          } satisfies MessageItem,
          wasCreated: false,
        };
      }
      const conversationSnapshot = await transaction.get(conversationRef);
      transaction.set(conversationRef, {
        id: context.id,
        patientProfileId: context.patientUserId,
        patientUserId: context.patientUserId,
        doctorProfileId: context.doctorProfileId,
        doctorUserId: context.doctorUserId,
        needId: context.requestId,
        lastMessageAt: now,
        updatedAt: now,
        ...(!conversationSnapshot.exists ? { createdAt: now } : {}),
      }, { merge: true });
      transaction.create(messageRef, {
        ...message,
        clientMessageId: requestMessageId,
        conversationId: context.id,
        receiverUserId: recipientUserId,
        sentAt: now,
      });
      return { message, wasCreated: true };
    });

    if (persistedResult.wasCreated) {
      try {
        await this.notifications.publish({
          userId: recipientUserId,
          senderUserId: firebaseUser.uid,
          type: NotificationType.NEW_MESSAGE,
          title: isDoctor
            ? 'Nouveau message de votre médecin'
            : 'Nouveau message d’un patient',
          body: message.body,
          targetUrl: `${isDoctor ? '/patient/profil?activeContent=messages&tab=messages&' : '/medecin/messages?'}conversation=${context.id}`,
          data: {
            conversationId: context.id,
            messageId,
          },
          idempotencyKey: `message:${messageId}`,
        });
      } catch (error) {
        this.logger.error(
          `Message ${messageId} was saved, but its notification could not be sent`,
          error instanceof Error ? error.stack : undefined,
        );
      }
    }
    return persistedResult.message;
  }

  async getConversationParticipants(userId: string, id: string): Promise<{ doctorUserId: string; patientUserId: string }> {
    const context = await this.getConversationContext(userId, id);
    return { doctorUserId: context.doctorUserId, patientUserId: context.patientUserId };
  }

  async getUnreadCount(userId: string, id: string): Promise<number> {
    await this.getConversationContext(userId, id);
    const snapshot = await this.firebase.getFirestore().collection('conversations').doc(id).collection('messages').where('receiverUserId', '==', userId).get();
    return snapshot.docs.filter((document) => !document.data().readAt).length;
  }

  private async getConversationContext(
    userId: string,
    id: string,
  ): Promise<ConversationContext> {
    const contexts = await this.findConversationContexts(userId);
    const context = contexts.find((item) => item.id === id);
    if (!context) {
      throw new NotFoundException('Conversation not found');
    }
    return context;
  }

  private async findConversationContexts(
    userId: string,
  ): Promise<ConversationContext[]> {
    const firestore = this.firebase.getFirestore();
    const userSnapshot = await firestore.collection('users').doc(userId).get();
    if (!userSnapshot.exists) throw new NotFoundException('Compte introuvable');
    const user = userSnapshot.data() as User;
    if (user.role !== AccountRole.DOCTOR && user.role !== AccountRole.PATIENT) {
      throw new ForbiddenException(
        'Seuls les patients et les médecins peuvent utiliser la messagerie',
      );
    }

    let doctorProfile: DoctorProfile | null = null;
    if (user.role === AccountRole.DOCTOR) {
      const profiles = await firestore
        .collection('doctorProfiles')
        .where('userId', '==', userId)
        .limit(1)
        .get();
      const profileDoc = profiles.docs[0];
      if (!profileDoc)
        throw new ForbiddenException('Profil médecin indisponible');
      doctorProfile = {
        ...(profileDoc.data() as DoctorProfile),
        id: (profileDoc.data() as DoctorProfile).id || profileDoc.id,
      };
      if (
        doctorProfile.verificationStatus !== DoctorVerificationStatus.VERIFIED
      ) {
        throw new ForbiddenException(
          'Seuls les médecins vérifiés peuvent utiliser la messagerie',
        );
      }
    }

    const needsSnapshot =
      user.role === AccountRole.DOCTOR
        ? null
        : await firestore
            .collection('medicalNeeds')
            .where('ownerUserId', '==', userId)
            .get();
    const patientNeeds = new Map(
      (needsSnapshot?.docs ?? []).map((document) => [
        document.id,
        document.data() as MedicalNeed,
      ]),
    );

    const proposals: Array<{ id: string; data: DoctorProposal }> = [];
    if (user.role === AccountRole.DOCTOR) {
      const snapshot = await firestore
        .collection('doctorProposals')
        .where('doctorProfileId', '==', doctorProfile!.id)
        .get();
      proposals.push(
        ...snapshot.docs.map((document) => ({
          id: document.id,
          data: document.data() as DoctorProposal,
        })),
      );
    } else {
      // Fetch proposals for all of the patient's needs in batches instead of
      // issuing one PostgreSQL query per need. The adapter currently evaluates
      // Firestore-compatible filters after loading each collection, so batching
      // materially reduces database round-trips.
      const needIds = [...patientNeeds.keys()];
      for (let offset = 0; offset < needIds.length; offset += 30) {
        const needIdBatch = needIds.slice(offset, offset + 30);
        const snapshot = await firestore
          .collection('doctorProposals')
          .where('needId', 'in', needIdBatch)
          .get();
        proposals.push(
          ...snapshot.docs.map((document) => ({
            id: document.id,
            data: document.data() as DoctorProposal,
          })),
        );
      }
    }

    const contexts = new Map<string, ConversationContext>();
    const userPromises = new Map<string, Promise<User | null>>();
    const doctorPromises = new Map<string, Promise<DoctorProfile>>();
    const needPromises = new Map<string, Promise<MedicalNeed | null>>();

    const loadUser = (id: string): Promise<User | null> => {
      let pending = userPromises.get(id);
      if (!pending) {
        pending = firestore
          .collection('users')
          .doc(id)
          .get()
          .then((snapshot) =>
            snapshot.exists ? (snapshot.data() as User) : null,
          );
        userPromises.set(id, pending);
      }
      return pending;
    };

    const loadDoctor = (id: string): Promise<DoctorProfile> => {
      let pending = doctorPromises.get(id);
      if (!pending) {
        pending = this.getDoctorProfile(id);
        doctorPromises.set(id, pending);
      }
      return pending;
    };

    const loadNeed = (id: string): Promise<MedicalNeed | null> => {
      const known = patientNeeds.get(id);
      if (known) return Promise.resolve(known);
      let pending = needPromises.get(id);
      if (!pending) {
        pending = firestore
          .collection('medicalNeeds')
          .doc(id)
          .get()
          .then((snapshot) =>
            snapshot.exists ? (snapshot.data() as MedicalNeed) : null,
          );
        needPromises.set(id, pending);
      }
      return pending;
    };

    await mapWithConcurrency(proposals, 8, async ({ data: proposal }) => {
      if (!ACTIVE_PROPOSAL_STATUSES.has(proposal.status)) return;

      const need = await loadNeed(proposal.needId);
      if (!need) return;
      if (
        (user.role === AccountRole.PATIENT && need.ownerUserId !== userId) ||
        (doctorProfile && proposal.doctorProfileId !== doctorProfile.id)
      ) {
        return;
      }

      const resolvedDoctor = doctorProfile
        ? doctorProfile
        : await loadDoctor(proposal.doctorProfileId);
      const [doctorUser, patient] = await Promise.all([
        loadUser(resolvedDoctor.userId),
        loadUser(need.ownerUserId),
      ]);
      if (
        !doctorUser ||
        doctorUser.role !== AccountRole.DOCTOR ||
        !patient ||
        patient.role !== AccountRole.PATIENT
      ) {
        return;
      }

      const doctorUserId = resolvedDoctor.userId;
      const id = conversationId(need.ownerUserId, resolvedDoctor.id);
      const interactionAt =
        asDate(proposal.updatedAt) ??
        asDate(proposal.proposedAt) ??
        new Date(0);
      const context: ConversationContext = {
        id,
        doctorProfileId: resolvedDoctor.id,
        doctorUserId,
        patientUserId: need.ownerUserId,
        peerName:
          doctorUserId === userId ? userName(patient) : userName(doctorUser),
        requestId: need.id,
        requestTitle: need.title,
        interactionAt,
      };
      const previous = contexts.get(id);
      if (!previous || previous.interactionAt < interactionAt) {
        contexts.set(id, context);
      }
    });
    // A confirmed appointment is also a valid reason to start a private
    // doctor-patient conversation, even when it was booked directly and has
    // no medical need/proposal attached.
    const appointmentsSnapshot = doctorProfile
      ? await firestore.collection('appointments')
          .where('doctorProfileId', '==', doctorProfile.id).get()
      : await firestore.collection('appointments')
          .where('patientProfileId', '==', (await firestore.collection('patientProfiles')
            .where('userId', '==', userId).limit(1).get()).docs[0]?.id ?? '__no_patient_profile__')
          .get();
    const confirmedAppointments = appointmentsSnapshot.docs
      .map((document) => ({
        id: document.id,
        data: document.data() as Appointment,
      }))
      .filter(({ data }) =>
        (data.status === 'confirmed' || data.status === 'completed') &&
        (doctorProfile
          ? data.doctorProfileId === doctorProfile.id
          : true),
      );

    const patientProfilePromises = new Map<string, Promise<PatientProfile | null>>();
    const loadPatientProfile = (id: string): Promise<PatientProfile | null> => {
      let pending = patientProfilePromises.get(id);
      if (!pending) {
        pending = firestore.collection('patientProfiles').doc(id).get().then(
          (snapshot) => snapshot.exists
            ? ({ ...(snapshot.data() as PatientProfile), id: snapshot.id })
            : null,
        );
        patientProfilePromises.set(id, pending);
      }
      return pending;
    };

    await mapWithConcurrency(confirmedAppointments, 8, async ({ id: appointmentId, data: appointment }) => {
      const [patientProfile, resolvedDoctor] = await Promise.all([
        loadPatientProfile(appointment.patientProfileId),
        doctorProfile
          ? Promise.resolve(doctorProfile)
          : loadDoctor(appointment.doctorProfileId),
      ]);
      if (!patientProfile || patientProfile.userId === undefined) return;
      if (user.role === AccountRole.PATIENT && patientProfile.userId !== userId) return;
      if (user.role === AccountRole.DOCTOR && resolvedDoctor.userId !== userId) return;

      const [patient, doctorUser] = await Promise.all([
        loadUser(patientProfile.userId),
        loadUser(resolvedDoctor.userId),
      ]);
      if (!patient || patient.role !== AccountRole.PATIENT ||
          !doctorUser || doctorUser.role !== AccountRole.DOCTOR) return;

      const id = conversationId(patientProfile.userId, resolvedDoctor.id);
      const interactionAt = asDate(appointment.updatedAt) ??
        asDate(appointment.createdAt) ?? new Date(0);
      const context: ConversationContext = {
        id,
        doctorProfileId: resolvedDoctor.id,
        doctorUserId: resolvedDoctor.userId,
        patientUserId: patientProfile.userId,
        peerName: resolvedDoctor.userId === userId ? userName(patient) : userName(doctorUser),
        requestId: appointmentId,
        requestTitle: 'Rendez-vous confirmé',
        interactionAt,
      };
      const previous = contexts.get(id);
      if (!previous || previous.interactionAt < interactionAt) {
        contexts.set(id, context);
      }
    });

    return [...contexts.values()];
  }

  private async getDoctorProfile(id: string): Promise<DoctorProfile> {
    const firestore = this.firebase.getFirestore();
    let snapshot = await firestore.collection('doctorProfiles').doc(id).get();
    if (!snapshot.exists) {
      const byId = await firestore
        .collection('doctorProfiles')
        .where('id', '==', id)
        .limit(1)
        .get();
      snapshot = byId.docs[0] ?? snapshot;
    }
    if (!snapshot.exists)
      throw new NotFoundException('Profil médecin introuvable');
    const profile = snapshot.data() as DoctorProfile;
    if (profile.verificationStatus !== DoctorVerificationStatus.VERIFIED) {
      throw new ForbiddenException(
        'Seuls les médecins vérifiés peuvent utiliser la messagerie',
      );
    }
    return { ...profile, id: profile.id || snapshot.id };
  }

  async listConversationsV2(
    firebaseUser: AuthenticatedSupabaseUser,
  ): Promise<{ items: ConversationListItem[] }> {
    const contexts = await this.findConversationContexts(firebaseUser.uid);
    const firestore = this.firebase.getFirestore();
    const items = await Promise.all(
      contexts.map(async (context) => {
        const messages = firestore
          .collection('conversations')
          .doc(context.id)
          .collection('messages');
        const [lastMessageSnapshot, receivedMessages] = await Promise.all([
          messages.orderBy('sentAt', 'desc').limit(1).get(),
          messages.where('receiverUserId', '==', firebaseUser.uid).get(),
        ]);
        const unreadCount = receivedMessages.docs.filter(
          (document) => !document.data().readAt,
        ).length;
        const lastMessage = lastMessageSnapshot.docs[0]?.data();
        const lastMessageAt = asDate(lastMessage?.sentAt);
        return {
          id: context.id,
          peerUserId:
            context.doctorUserId === firebaseUser.uid
              ? context.patientUserId
              : context.doctorUserId,
          peerName: context.peerName,
          requestId: context.requestId,
          requestTitle: context.requestTitle,
          preview:
            typeof lastMessage?.body === 'string' ? lastMessage.body : '',
          lastMessageAt: lastMessageAt?.toISOString() ?? null,
          unreadCount,
          interactionAt: context.interactionAt,
        };
      }),
    );

    return {
      items: items
        .sort((left, right) => {
          const leftTime = left.lastMessageAt
            ? new Date(left.lastMessageAt).getTime()
            : left.interactionAt.getTime();
          const rightTime = right.lastMessageAt
            ? new Date(right.lastMessageAt).getTime()
            : right.interactionAt.getTime();
          return rightTime - leftTime;
        })
        .map(({ interactionAt: _interactionAt, ...item }) => item),
    };
  }

  async listMessagesV2(
    firebaseUser: AuthenticatedSupabaseUser,
    id: string,
  ): Promise<{ items: MessageItem[] }> {
    const context = await this.getConversationContext(firebaseUser.uid, id);
    const now = new Date();
    const messages = this.firebase
      .getFirestore()
      .collection('conversations')
      .doc(context.id)
      .collection('messages');
    const [snapshot, receivedMessages] = await Promise.all([
      messages.orderBy('sentAt', 'desc').limit(100).get(),
      messages.where('receiverUserId', '==', firebaseUser.uid).get(),
    ]);

    // `readAt` is reported below as `now` for unread received messages, so it
    // must actually be persisted, otherwise the client is lied to and unread
    // counts never decrease after listing a conversation.
    const unreadMessages = receivedMessages.docs.filter(
      (document) => !document.data().readAt,
    );
    for (let offset = 0; offset < unreadMessages.length; offset += 450) {
      const batch = this.firebase.getFirestore().batch();
      for (const document of unreadMessages.slice(offset, offset + 450)) {
        batch.update(document.ref, { readAt: now });
      }
      await batch.commit();
    }

    const notificationSnapshot = await this.firebase
      .getFirestore()
      .collection('notifications')
      .where('conversationId', '==', context.id)
      .get();
    const unreadNotifications = notificationSnapshot.docs.filter(
      (document) =>
        document.data().userId === firebaseUser.uid && !document.data().readAt,
    );
    for (
      let offset = 0;
      offset < unreadNotifications.length;
      offset += 450
    ) {
      const batch = this.firebase.getFirestore().batch();
      for (const document of unreadNotifications.slice(offset, offset + 450)) {
        batch.update(document.ref, { readAt: now, updatedAt: now });
      }
      await batch.commit();
    }

    const items = snapshot.docs
      .reverse()
      .map((document): MessageItem | null => {
        const data = document.data();
        const sentAt = asDate(data.sentAt);
        if (!sentAt || typeof data.body !== 'string') {
          this.logger.warn(`Ignoring malformed message ${document.id}`);
          return null;
        }
        return {
          id: document.id,
          senderUserId: String(data.senderUserId ?? ''),
          body: data.body,
          clientMessageId: typeof data.clientMessageId === 'string' ? data.clientMessageId : undefined,
          sentAt: sentAt.toISOString(),
          readAt:
            data.receiverUserId === firebaseUser.uid && !data.readAt
              ? now.toISOString()
              : (asDate(data.readAt)?.toISOString() ?? null),
        } satisfies MessageItem;
      })
      .filter((item: MessageItem | null): item is MessageItem => item !== null);
    return { items };
  }

  async markConversationReadV2(
    firebaseUser: AuthenticatedSupabaseUser,
    id: string,
  ): Promise<{
    conversationId: string;
    updated: number;
    notificationsUpdated: number;
    readAt: string;
  }> {
    const context = await this.getConversationContext(firebaseUser.uid, id);
    const messages = this.firebase
      .getFirestore()
      .collection('conversations')
      .doc(context.id)
      .collection('messages');
    const received = await messages
      .where('receiverUserId', '==', firebaseUser.uid)
      .get();
    const unread = received.docs.filter((document) => !document.data().readAt);
    const notificationSnapshot = await this.firebase
      .getFirestore()
      .collection('notifications')
      .where('conversationId', '==', context.id)
      .get();
    const unreadNotifications = notificationSnapshot.docs.filter(
      (document) =>
        document.data().userId === firebaseUser.uid && !document.data().readAt,
    );
    const readAt = new Date();

    for (let offset = 0; offset < unread.length; offset += 450) {
      const batch = this.firebase.getFirestore().batch();
      for (const document of unread.slice(offset, offset + 450)) {
        batch.update(document.ref, { readAt });
      }
      await batch.commit();
    }

    for (
      let offset = 0;
      offset < unreadNotifications.length;
      offset += 450
    ) {
      const batch = this.firebase.getFirestore().batch();
      for (const document of unreadNotifications.slice(offset, offset + 450)) {
        batch.update(document.ref, { readAt, updatedAt: readAt });
      }
      await batch.commit();
    }

    return {
      conversationId: context.id,
      updated: unread.length,
      notificationsUpdated: unreadNotifications.length,
      readAt: readAt.toISOString(),
    };
  }

  async sendMessageV2(
    firebaseUser: AuthenticatedSupabaseUser,
    id: string,
    rawBody: unknown,
    clientMessageId?: unknown,
  ): Promise<MessageItem & { wasCreated?: boolean; clientMessageId?: string }> {
    if (
      typeof rawBody !== 'string' ||
      !rawBody.trim() ||
      rawBody.trim().length > 4000
    ) {
      throw new BadRequestException(
        'Message body must contain 1 to 4000 characters',
      );
    }
    // Older web clients may omit the key; mobile clients send a stable key.
    const requestMessageId =
      clientMessageId === undefined || clientMessageId === null
        ? randomUUID()
        : typeof clientMessageId === 'string' &&
            /^[A-Za-z0-9_-]{16,128}$/.test(clientMessageId)
          ? clientMessageId
          : (() => {
              throw new BadRequestException('clientMessageId invalide');
            })();

    const context = await this.getConversationContext(firebaseUser.uid, id);
    const isDoctor = context.doctorUserId === firebaseUser.uid;
    const recipientUserId = isDoctor
      ? context.patientUserId
      : context.doctorUserId;
    const now = new Date();
    const messageId = createHash('sha256')
      .update(`${firebaseUser.uid}:${context.id}:${requestMessageId}`)
      .digest('hex');
    const firestore = this.firebase.getFirestore();
    const conversationRef = firestore.collection('conversations').doc(context.id);
    const messageRef = conversationRef.collection('messages').doc(messageId);
    const message: MessageItem = {
      id: messageId,
      senderUserId: firebaseUser.uid,
      body: rawBody.trim(),
      sentAt: now.toISOString(),
      readAt: null,
    };

    const persistedResult = await firestore.runTransaction(async (transaction) => {
      const existing = await transaction.get(messageRef);
      if (existing.exists) {
        const data = existing.data()!;
        if (data.senderUserId !== firebaseUser.uid || data.body !== message.body) {
          throw new ConflictException('Cet identifiant de message est déjà utilisé.');
        }
        const rawSentAt = data.sentAt;
        const sentAt = rawSentAt instanceof Date
          ? rawSentAt
          : rawSentAt?.toDate?.() ?? new Date(rawSentAt);
        const rawReadAt = data.readAt;
        const readAt = rawReadAt instanceof Date
          ? rawReadAt.toISOString()
          : rawReadAt?.toDate?.()?.toISOString?.() ?? null;
        return {
          message: {
            id: existing.id,
            senderUserId: String(data.senderUserId),
            body: String(data.body),
            sentAt: sentAt.toISOString(),
            readAt,
          } satisfies MessageItem,
          wasCreated: false,
        };
      }

      const conversationSnapshot = await transaction.get(conversationRef);
      transaction.set(
        conversationRef,
        {
          id: context.id,
          patientProfileId: context.patientUserId,
          patientUserId: context.patientUserId,
          doctorProfileId: context.doctorProfileId,
          doctorUserId: context.doctorUserId,
          needId: context.requestId,
          lastMessageAt: now,
          updatedAt: now,
          ...(!conversationSnapshot.exists ? { createdAt: now } : {}),
        },
        { merge: true },
      );
      transaction.create(messageRef, {
        ...message,
        clientMessageId: requestMessageId,
        conversationId: context.id,
        receiverUserId: recipientUserId,
        sentAt: now,
      });
      return { message, wasCreated: true };
    });

    if (persistedResult.wasCreated) {
      try {
        await this.notifications.publish({
          userId: recipientUserId,
          type: NotificationType.NEW_MESSAGE,
          title: isDoctor
            ? 'Nouveau message de votre médecin'
            : 'Nouveau message d’un patient',
          body: message.body,
          targetUrl: `${isDoctor ? '/patient/profil?activeContent=messages&tab=messages&' : '/medecin/messages?'}conversation=${context.id}`,
          data: { conversationId: context.id, messageId },
        });
      } catch (error) {
        this.logger.error(
          `Message ${messageId} was saved, but its notification could not be sent`,
          error instanceof Error ? error.stack : undefined,
        );
      }
    }

    return {
      ...persistedResult.message,
      clientMessageId: requestMessageId,
      wasCreated: persistedResult.wasCreated,
    };
  }
}