import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  AccountRole,
  AccountStatus,
  BloodType,
  DoctorVerificationStatus,
  Gender,
  type DoctorProfile,
  type PatientProfile,
  type User,
} from '../interfaces/database';
import { FirebaseService } from '../firebase/firebase.service';
import type { AuthenticatedSupabaseUser } from './authenticated-request.interface';
import {
  SupabaseAuthService,
  type SupabaseAuthUser,
} from '../firebase/supabase-auth.service';

export interface RegisterUserRequest {
  firstName: string;
  lastName: string;
  phone: string;
  role: AccountRole;
  specialty?: string;
  registrationNumber?: string;
  email: string;
  password: string;
}

export interface LoginRequest {
  email: string;
  password: string;
}

export interface RefreshRequest {
  refreshToken: string;
}

export interface ResetPasswordRequest {
  email: string;
}

export interface UpdateAdminProfileRequest {
  firstName: string;
  lastName: string;
  phone: string;
}

export interface AuthProfile {
  id: string;
  firstName: string;
  lastName: string;
  email: string | null;
  phone: string | null;
  role: AccountRole;
  specialty: string | null;
  registrationNumber: string | null;
  status: AccountStatus;
  emailVerified: boolean;
  phoneVerified: boolean;
}

export interface PatientProfileResponse {
  id: string;
  fullName: string;
  dateOfBirth: Date | null;
  gender: Gender;
  bloodType: BloodType;
  verified: boolean;
  address: {
    city: string;
    district: string;
  } | null;
}

export interface AuthProfileResponse {
  user: AuthProfile;
  patient: PatientProfileResponse;
}

export interface AuthSession {
  user: AuthProfile;
  idToken: string;
  refreshToken: string;
  expiresIn: number;
  tokenType: 'Bearer';
}

interface GoogleAuthIdentity {
  uid: string;
  email: string;
  email_verified: true;
  displayName: string;
  phoneNumber: string;
}

@Injectable()
export class AuthService {

  constructor(
    private readonly firebase: FirebaseService,
    private readonly supabaseAuth: SupabaseAuthService,
  ) {}

  async register(request: RegisterUserRequest): Promise<{ user: AuthProfile; message: string }> {
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      throw new BadRequestException('A registration object is required');
    }

    const firstName = this.requireText(request.firstName, 'firstName');
    const lastName = this.requireText(request.lastName, 'lastName');
    const phone = this.requireText(request.phone, 'phone');
    const email = this.requireText(request.email, 'email').toLowerCase();
    if (typeof request.password !== 'string' || request.password.length < 8) {
      throw new BadRequestException(
        'password must contain at least 8 characters',
      );
    }
    if (
      request.role !== AccountRole.PATIENT &&
      request.role !== AccountRole.DOCTOR
    ) {
      throw new BadRequestException(
        'Only patient or doctor roles can register',
      );
    }
    if (
      request.specialty !== undefined &&
      typeof request.specialty !== 'string'
    ) {
      throw new BadRequestException('specialty must be a string');
    }
    if (
      request.registrationNumber !== undefined &&
      typeof request.registrationNumber !== 'string'
    ) {
      throw new BadRequestException('registrationNumber must be a string');
    }

    const existingByEmail = await this.firebase.getFirestore().collection('users')
      .where('email', '==', email).limit(2).get();
    if (existingByEmail.size > 1) throw new ConflictException('Plusieurs comptes utilisent cet e-mail.');
    const linkedAccount = existingByEmail.docs[0]?.data() as (User & { supabaseUserId?: string }) | undefined;
    if (linkedAccount && linkedAccount.role !== request.role) {
      throw new ConflictException('Un compte MediLink existe déjà avec un autre type de profil.');
    }
    const identity = await this.supabaseAuth.signUp(email, request.password, {
      first_name: firstName, last_name: lastName, phone,
    });
    const uid = identity.user?.id;
    if (!uid) throw new ServiceUnavailableException('Supabase Auth n’a retourné aucun identifiant utilisateur.');

    const firestore = this.firebase.getFirestore();
    const userRef = firestore.collection('users').doc(uid);
    const doctorProfileRef = firestore.collection('doctorProfiles').doc(uid);
    const now = new Date();
    let user: User;
    if (linkedAccount && existingByEmail.docs[0]) {
      user = { ...linkedAccount, supabaseUserId: uid, updatedAt: now } as User;
      await existingByEmail.docs[0].ref.update({ supabaseUserId: uid, updatedAt: now });
    } else {
      user = {
        id: uid, firstName, lastName, role: request.role,
        status: request.role === AccountRole.DOCTOR ? AccountStatus.PENDING : AccountStatus.ACTIVE,
        email, phone,
        specialty: request.role === AccountRole.DOCTOR ? request.specialty?.trim() || null : null,
        registrationNumber: request.role === AccountRole.DOCTOR ? request.registrationNumber?.trim() || null : null,
        emailVerified: Boolean(identity.user.email_confirmed_at), phoneVerified: false,
        lastLoginAt: now, createdAt: now, updatedAt: now,
      };
      await firestore.runTransaction(async (transaction) => {
        const existingUser = await transaction.get(userRef);
        if (existingUser.exists) throw new ConflictException('Ce compte est déjà enregistré.');
        const existingDoctorProfile = request.role === AccountRole.DOCTOR ? await transaction.get(doctorProfileRef) : null;
        if (existingDoctorProfile?.exists) throw new ConflictException('Un profil professionnel existe déjà pour ce compte.');
        transaction.create(userRef, user);
        if (request.role === AccountRole.DOCTOR) {
          const doctorProfile: DoctorProfile = {
            id: uid, userId: uid, fullName: `${firstName} ${lastName}`.trim(),
            registrationNumber: user.registrationNumber ?? '', bio: '', yearsOfExperience: 0,
            consultationFee: 0, currency: 'XAF', defaultAppointmentDurationMinutes: 30,
            professionalAddress: null, verificationStatus: DoctorVerificationStatus.PENDING,
            verifiedAt: null, createdAt: now, updatedAt: now,
          };
          transaction.create(doctorProfileRef, doctorProfile);
        }
      });
    }
    return { user: this.toProfile(user), message: 'Un e-mail de confirmation Supabase a été envoyé si la confirmation est activée.' };
  }

  /** Google OAuth: identify an existing account without assigning any role from client input. */
  async googleStatus(
    rawToken: unknown,
  ): Promise<{ registered: false } | { registered: true; user: AuthProfile }> {
    const identity = await this.verifyGoogleIdentity(rawToken);
    const users = this.firebase.getFirestore().collection('users');
    let snapshot = await users.doc(identity.uid).get();
    if (!snapshot.exists) {
      const matchingEmail = await users
        .where('email', '==', identity.email.toLowerCase())
        .limit(2)
        .get();
      if (matchingEmail.size > 1) {
        throw new ConflictException('Plusieurs comptes utilisent cet e-mail.');
      }
      snapshot = matchingEmail.docs[0] ?? snapshot;
    }
    if (!snapshot.exists) {
      return { registered: false };
    }
    const user = snapshot.data() as User & { supabaseUserId?: string };
    this.assertAccountCanSignIn(user);
    if (user.email?.toLowerCase() !== identity.email.toLowerCase()) {
      throw new ConflictException(
        'Ce compte possède une autre adresse e-mail. Contactez le support.',
      );
    }
    await snapshot.ref.update({
      lastLoginAt: new Date(),
      emailVerified: true,
      updatedAt: new Date(),
      supabaseUserId: identity.uid,
    });
    return {
      registered: true,
      user: this.toProfile({ ...user, emailVerified: true }),
    };
  }

  /** New Google identities may choose only patient or doctor; admin never. */
  async googleComplete(
    rawToken: unknown,
    role: unknown,
  ): Promise<{ user: AuthProfile }> {
    const identity = await this.verifyGoogleIdentity(rawToken);
    if (role !== AccountRole.PATIENT && role !== AccountRole.DOCTOR) {
      throw new BadRequestException('Choisissez le profil Patient ou Médecin.');
    }
    const db = this.firebase.getFirestore();
    const ref = db.collection('users').doc(identity.uid);
    const doctorRef = db.collection('doctorProfiles').doc(identity.uid);
    const email = identity.email!.trim().toLowerCase();
    await this.assertNoOtherEmailAccount(identity.uid, email);
    const parts = identity.displayName
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const firstName = parts[0]?.slice(0, 80) || 'Utilisateur';
    const lastName = parts.slice(1).join(' ').slice(0, 80);
    const now = new Date();
    const user: User = {
      id: identity.uid,
      firstName,
      lastName,
      role,
      email,
      phone: identity.phoneNumber,
      specialty: null,
      registrationNumber: null,
      status:
        role === AccountRole.DOCTOR
          ? AccountStatus.PENDING
          : AccountStatus.ACTIVE,
      emailVerified: true,
      phoneVerified: Boolean(identity.phoneNumber),
      lastLoginAt: now,
      createdAt: now,
      updatedAt: now,
    };
    await db.runTransaction(async (tx) => {
      const [existing, doctorProfile] = await Promise.all([
        tx.get(ref),
        role === AccountRole.DOCTOR ? tx.get(doctorRef) : Promise.resolve(null),
      ]);
      if (existing.exists) {
        throw new ConflictException(
          'Ce compte est déjà inscrit. Reconnectez-vous avec Google.',
        );
      }
      if (doctorProfile?.exists)
        throw new ConflictException('Un profil médecin existe déjà.');
      tx.create(ref, user);
      if (role === AccountRole.DOCTOR) {
        const profile: DoctorProfile = {
          id: identity.uid,
          userId: identity.uid,
          fullName: `${firstName} ${lastName}`.trim(),
          registrationNumber: '',
          bio: '',
          yearsOfExperience: 0,
          consultationFee: 0,
          currency: 'XAF',
          defaultAppointmentDurationMinutes: 30,
          professionalAddress: null,
          verificationStatus: DoctorVerificationStatus.PENDING,
          verifiedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        tx.create(doctorRef, profile);
      }
    });
    return { user: this.toProfile(user) };
  }

  private async verifyGoogleIdentity(
    rawToken: unknown,
  ): Promise<GoogleAuthIdentity> {
    if (typeof rawToken !== 'string' || !rawToken || rawToken.length > 10000) {
      throw new BadRequestException('Jeton Google requis');
    }
    if (this.supabaseAuth.isSupabaseAccessToken(rawToken)) {
      const user = await this.supabaseAuth.verifyGoogleUser(rawToken);
      const metadata = user.user_metadata ?? {};
      const displayName =
        this.stringMetadata(metadata, 'full_name') ??
        this.stringMetadata(metadata, 'name') ??
        [
          this.stringMetadata(metadata, 'given_name'),
          this.stringMetadata(metadata, 'family_name'),
        ]
          .filter(Boolean)
          .join(' ');
      return {
        uid: user.id,
        email: user.email!,
        email_verified: true,
        displayName,
        phoneNumber: user.phone ?? '',
      };
    }
    throw new UnauthorizedException('Un jeton d’accès Supabase est requis.');
  }

  private stringMetadata(
    metadata: SupabaseAuthUser['user_metadata'],
    key: string,
  ): string | undefined {
    const value = metadata?.[key];
    return typeof value === 'string' ? value : undefined;
  }

  private async assertNoOtherEmailAccount(
    uid: string,
    email: string,
  ): Promise<void> {
    const snapshot = await this.firebase
      .getFirestore()
      .collection('users')
      .where('email', '==', email)
      .get();
    if (snapshot.docs.some((doc) => doc.id !== uid)) {
      throw new ConflictException(
        'Un compte MediLink existe déjà avec cet e-mail. Connectez-vous avec votre méthode habituelle avant de lier Google.',
      );
    }
  }

  async login(request: LoginRequest): Promise<AuthSession> {
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      throw new BadRequestException('A login object is required');
    }
    const email = this.requireText(request.email, 'email').toLowerCase();
    if (typeof request.password !== 'string' || request.password.length === 0) {
      throw new BadRequestException('password is required');
    }

    const identity = await this.supabaseAuth.signInWithPassword(email, request.password);
    if (!identity.user.email_confirmed_at) {
      throw new ForbiddenException(
        'Votre adresse e-mail n’a pas encore été vérifiée. Consultez votre boîte de réception et cliquez sur le lien de confirmation avant de vous connecter.',
      );
    }
    const users = this.firebase.getFirestore().collection('users');
    let userSnapshot = await users.doc(identity.user.id).get();
    if (!userSnapshot.exists) {
      const mapped = await users.where('supabaseUserId', '==', identity.user.id).limit(2).get();
      if (mapped.size > 1) throw new ConflictException('Identité Supabase ambiguë.');
      userSnapshot = mapped.docs[0] ?? userSnapshot;
    }
    if (!userSnapshot.exists && identity.user.email) {
      const matches = await users.where('email', '==', identity.user.email.toLowerCase()).limit(2).get();
      if (matches.size > 1) throw new ConflictException('Plusieurs comptes utilisent cet e-mail.');
      userSnapshot = matches.docs[0] ?? userSnapshot;
    }
    if (!userSnapshot.exists) throw new UnauthorizedException('Aucun profil MediLink associé à ce compte.');
    const user = userSnapshot.data() as User & { supabaseUserId?: string };
    this.assertAccountCanSignIn(user);
    const updates: Partial<User> = {
      lastLoginAt: new Date(),
      updatedAt: new Date(),
      email: identity.user.email ?? user.email,
      emailVerified: true,
    };
    if (identity.user.phone) {
      updates.phone = identity.user.phone;
      updates.phoneVerified = true;
    }
    await userSnapshot.ref.update({ ...updates, supabaseUserId: identity.user.id });

    return {
      user: this.toProfile({ ...user, ...updates }),
      idToken: identity.access_token,
      refreshToken: identity.refresh_token,
      expiresIn: identity.expires_in,
      tokenType: 'Bearer',
    };
  }

  async refresh(request: RefreshRequest): Promise<AuthSession> {
    if (
      !request ||
      typeof request !== 'object' ||
      typeof request.refreshToken !== 'string' ||
      request.refreshToken.trim().length === 0
    ) {
      throw new BadRequestException('refreshToken is required');
    }

    return this.refreshSupabaseSession(request.refreshToken);
  }

  async resetPassword(
    request: ResetPasswordRequest,
  ): Promise<{ message: string }> {
    if (!request || typeof request !== 'object') {
      throw new BadRequestException('An email is required');
    }
    const email = this.requireText(request.email, 'email').toLowerCase();

    await this.supabaseAuth.sendPasswordReset(email);

    return {
      message: 'If this account exists, a password reset email has been sent.',
    };
  }

  async getProfile(
    firebaseUser: Pick<AuthenticatedSupabaseUser, 'uid'>,
  ): Promise<AuthProfileResponse> {
    const user = await this.getStoredUser(firebaseUser.uid);
    const patientSnapshot = await this.firebase
      .getFirestore()
      .collection('patients')
      .doc(firebaseUser.uid)
      .get();
    const patient = patientSnapshot.exists
      ? (patientSnapshot.data() as PatientProfile)
      : null;

    return {
      user: this.toProfile(user),
      patient: {
        id: patient?.id ?? firebaseUser.uid,
        fullName:
          patient?.fullName ?? `${user.firstName} ${user.lastName}`.trim(),
        dateOfBirth: patient?.dateOfBirth ?? null,
        gender: patient?.gender ?? Gender.UNDISCLOSED,
        bloodType: patient?.bloodType ?? BloodType.UNKNOWN,
        verified: false,
        address: null,
      },
    };
  }

  async updateAdminProfile(
    uid: string,
    body: UpdateAdminProfileRequest,
  ): Promise<{ user: AuthProfile }> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('Profile data is required');
    }
    const firstName = this.requireText(body.firstName, 'firstName');
    const lastName = this.requireText(body.lastName, 'lastName');
    const phone = this.requireText(body.phone, 'phone');
    if (firstName.length > 80 || lastName.length > 80 || phone.length > 30) {
      throw new BadRequestException('Profile fields exceed maximum length');
    }
    if (!/^[+0-9() .-]{6,30}$/.test(phone)) {
      throw new BadRequestException('Invalid phone number');
    }
    const ref = this.firebase.getFirestore().collection('users').doc(uid);
    await this.firebase.getFirestore().runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) throw new NotFoundException('Account not found');
      const user = snapshot.data() as User;
      if (
        user.role !== AccountRole.ADMIN ||
        user.status !== AccountStatus.ACTIVE
      ) {
        throw new ForbiddenException(
          'Seul un administrateur actif peut modifier ce profil',
        );
      }
      transaction.update(ref, {
        firstName,
        lastName,
        phone,
        updatedAt: new Date(),
      });
    });
    const updated = await this.getStoredUser(uid);
    return { user: this.toProfile(updated) };
  }

  async logout(_firebaseUser: AuthenticatedSupabaseUser, token: string): Promise<{ message: string }> {
    await this.supabaseAuth.signOut(token);
    return { message: 'Supabase session revoked' };
  }

  private async refreshSupabaseSession(refreshToken: string): Promise<AuthSession> {
    const tokens = await this.supabaseAuth.refresh(refreshToken);
    const identity = tokens.user;
    const users = this.firebase.getFirestore().collection('users');
    let snapshot = await users.doc(identity.id).get();
    if (!snapshot.exists) {
      const mapped = await users.where('supabaseUserId', '==', identity.id).limit(2).get();
      if (mapped.size > 1) throw new ConflictException('Identité Supabase ambiguë');
      snapshot = mapped.docs[0] ?? snapshot;
    }
    if (!snapshot.exists && identity.email) {
      const matches = await users.where('email', '==', identity.email.toLowerCase()).limit(2).get();
      if (matches.size > 1) throw new ConflictException('Adresse de compte ambiguë');
      snapshot = matches.docs[0] ?? snapshot;
    }
    if (!snapshot.exists) throw new NotFoundException("Compte d'application introuvable");
    const user = snapshot.data() as User & { supabaseUserId?: string };
    this.assertAccountCanSignIn(user);
    if (user.supabaseUserId !== identity.id) await snapshot.ref.update({ supabaseUserId: identity.id });
    return {
      user: this.toProfile(user), idToken: tokens.access_token,
      refreshToken: tokens.refresh_token, expiresIn: tokens.expires_in,
      tokenType: 'Bearer',
    };
  }

  private async getStoredUser(uid: string): Promise<User> {
    const snapshot = await this.firebase
      .getFirestore()
      .collection('users')
      .doc(uid)
      .get();
    if (!snapshot.exists) {
      throw new NotFoundException('Application account not found');
    }
    return snapshot.data() as User;
  }

  private assertAccountCanSignIn(user: User): void {
    if (
      user.status === AccountStatus.SUSPENDED ||
      user.status === AccountStatus.DELETED
    ) {
      throw new ForbiddenException("Ce compte n'est pas actif");
    }
  }

  private toProfile(user: User): AuthProfile {
    return {
      id: user.id,
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      phone: user.phone,
      role: user.role,
      specialty: user.specialty,
      registrationNumber: user.registrationNumber,
      status: user.status,
      emailVerified: user.emailVerified,
      phoneVerified: user.phoneVerified,
    };
  }

  private requireText(value: unknown, field: string): string {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new BadRequestException(`${field} is required`);
    }
    return value.trim();
  }

  async googleStatusV2(
    rawToken: unknown,
  ): Promise<{ registered: false } | { registered: true; user: AuthProfile }> {
    const identity = await this.verifyGoogleIdentity(rawToken);
    const users = this.firebase.getFirestore().collection('users');
    let snapshot = await users.doc(identity.uid).get();
    if (!snapshot.exists) {
      const matches = await users.where('email', '==', identity.email.toLowerCase()).limit(2).get();
      if (matches.size > 1) throw new ConflictException('Plusieurs comptes utilisent cet e-mail.');
      snapshot = matches.docs[0] ?? snapshot;
    }
    if (!snapshot.exists) {
      return { registered: false };
    }
    const user = snapshot.data() as User & { supabaseUserId?: string };
    this.assertAccountCanSignIn(user);
    if (user.email!.toLowerCase() !== identity.email!.toLowerCase()) {
      throw new ConflictException(
        'Ce compte possède une autre adresse e-mail. Contactez le support.',
      );
    }
    await snapshot.ref.update({
      lastLoginAt: new Date(),
      emailVerified: true,
      updatedAt: new Date(),
      supabaseUserId: identity.uid,
    });
    return {
      registered: true,
      user: this.toProfile({ ...user, emailVerified: true }),
    };
  }

  async googleCompleteV2(
    rawToken: unknown,
    role: unknown,
  ): Promise<{ user: AuthProfile }> {
    const identity = await this.verifyGoogleIdentity(rawToken);
    if (role !== AccountRole.PATIENT && role !== AccountRole.DOCTOR) {
      throw new BadRequestException('Choisissez le profil Patient ou Médecin.');
    }
    const db = this.firebase.getFirestore();
    const ref = db.collection('users').doc(identity.uid);
    const doctorRef = db.collection('doctorProfiles').doc(identity.uid);
    const email = identity.email!.trim().toLowerCase();
    await this.assertNoOtherEmailAccount(identity.uid, email);
    const parts = identity.displayName
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const firstName = parts[0]?.slice(0, 80) || 'Utilisateur';
    const lastName = parts.slice(1).join(' ').slice(0, 80);
    const now = new Date();
    const user: User = {
      id: identity.uid,
      firstName,
      lastName,
      role,
      email,
      phone: identity.phoneNumber,
      specialty: null,
      registrationNumber: null,
      status:
        role === AccountRole.DOCTOR
          ? AccountStatus.PENDING
          : AccountStatus.ACTIVE,
      emailVerified: true,
      phoneVerified: Boolean(identity.phoneNumber),
      lastLoginAt: now,
      createdAt: now,
      updatedAt: now,
    };
    await db.runTransaction(async (tx) => {
      const [existing, doctorProfile] = await Promise.all([
        tx.get(ref),
        role === AccountRole.DOCTOR ? tx.get(doctorRef) : Promise.resolve(null),
      ]);
      if (existing.exists) {
        throw new ConflictException(
          'Ce compte est déjà inscrit. Reconnectez-vous avec Google.',
        );
      }
      if (doctorProfile?.exists)
        throw new ConflictException('Un profil médecin existe déjà.');
      tx.create(ref, user);
      if (role === AccountRole.DOCTOR) {
        const profile: DoctorProfile = {
          id: identity.uid,
          userId: identity.uid,
          fullName: `${firstName} ${lastName}`.trim(),
          registrationNumber: '',
          bio: '',
          yearsOfExperience: 0,
          consultationFee: 0,
          currency: 'XAF',
          defaultAppointmentDurationMinutes: 30,
          professionalAddress: null,
          verificationStatus: DoctorVerificationStatus.PENDING,
          verifiedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        tx.create(doctorRef, profile);
      }
    });
    return { user: this.toProfile(user) };
  }

  async registerV2(request: RegisterUserRequest): Promise<{ user: AuthProfile; message: string }> {
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      throw new BadRequestException('A registration object is required');
    }

    const firstName = this.requireText(request.firstName, 'firstName');
    const lastName = this.requireText(request.lastName, 'lastName');
    const phone = this.requireText(request.phone, 'phone');
    const email = this.requireText(request.email, 'email').toLowerCase();
    if (typeof request.password !== 'string' || request.password.length < 8) {
      throw new BadRequestException(
        'password must contain at least 8 characters',
      );
    }
    if (
      request.role !== AccountRole.PATIENT &&
      request.role !== AccountRole.DOCTOR
    ) {
      throw new BadRequestException(
        'Only patient or doctor roles can register',
      );
    }
    if (
      request.specialty !== undefined &&
      typeof request.specialty !== 'string'
    ) {
      throw new BadRequestException('specialty must be a string');
    }
    if (
      request.registrationNumber !== undefined &&
      typeof request.registrationNumber !== 'string'
    ) {
      throw new BadRequestException('registrationNumber must be a string');
    }

    const existingByEmail = await this.firebase.getFirestore().collection('users')
      .where('email', '==', email).limit(2).get();
    if (existingByEmail.size > 1) throw new ConflictException('Plusieurs comptes utilisent cet e-mail.');
    const linkedAccount = existingByEmail.docs[0]?.data() as (User & { supabaseUserId?: string }) | undefined;
    if (linkedAccount && linkedAccount.role !== request.role) {
      throw new ConflictException('Un compte MediLink existe déjà avec un autre type de profil.');
    }
    const identity = await this.supabaseAuth.signUp(email, request.password, {
      first_name: firstName, last_name: lastName, phone,
    });
    const uid = identity.user?.id;
    if (!uid) throw new ServiceUnavailableException('Supabase Auth n’a retourné aucun identifiant utilisateur.');

    const firestore = this.firebase.getFirestore();
    const userRef = firestore.collection('users').doc(uid);
    const doctorProfileRef = firestore.collection('doctorProfiles').doc(uid);
    const now = new Date();
    let user: User;
    if (linkedAccount && existingByEmail.docs[0]) {
      user = { ...linkedAccount, supabaseUserId: uid, updatedAt: now } as User;
      await existingByEmail.docs[0].ref.update({ supabaseUserId: uid, updatedAt: now });
    } else {
      user = {
        id: uid, firstName, lastName, role: request.role,
        status: request.role === AccountRole.DOCTOR ? AccountStatus.PENDING : AccountStatus.ACTIVE,
        email, phone,
        specialty: request.role === AccountRole.DOCTOR ? request.specialty?.trim() || null : null,
        registrationNumber: request.role === AccountRole.DOCTOR ? request.registrationNumber?.trim() || null : null,
        emailVerified: Boolean(identity.user.email_confirmed_at), phoneVerified: false,
        lastLoginAt: now, createdAt: now, updatedAt: now,
      };
      await firestore.runTransaction(async (transaction) => {
        const existingUser = await transaction.get(userRef);
        if (existingUser.exists) throw new ConflictException('Ce compte est déjà enregistré.');
        const existingDoctorProfile = request.role === AccountRole.DOCTOR ? await transaction.get(doctorProfileRef) : null;
        if (existingDoctorProfile?.exists) throw new ConflictException('Un profil professionnel existe déjà pour ce compte.');
        transaction.create(userRef, user);
        if (request.role === AccountRole.DOCTOR) {
          const doctorProfile: DoctorProfile = {
            id: uid, userId: uid, fullName: `${firstName} ${lastName}`.trim(),
            registrationNumber: user.registrationNumber ?? '', bio: '', yearsOfExperience: 0,
            consultationFee: 0, currency: 'XAF', defaultAppointmentDurationMinutes: 30,
            professionalAddress: null, verificationStatus: DoctorVerificationStatus.PENDING,
            verifiedAt: null, createdAt: now, updatedAt: now,
          };
          transaction.create(doctorProfileRef, doctorProfile);
        }
      });
    }
    return { user: this.toProfile(user), message: 'Un e-mail de confirmation Supabase a été envoyé si la confirmation est activée.' };
  }

  async loginV2(request: LoginRequest): Promise<AuthSession> {
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      throw new BadRequestException('A login object is required');
    }
    const email = this.requireText(request.email, 'email').toLowerCase();
    if (typeof request.password !== 'string' || request.password.length === 0) {
      throw new BadRequestException('password is required');
    }

    const identity = await this.supabaseAuth.signInWithPassword(email, request.password);
    if (!identity.user.email_confirmed_at) {
      throw new ForbiddenException(
        'Votre adresse e-mail n’a pas encore été vérifiée. Consultez votre boîte de réception et cliquez sur le lien de confirmation avant de vous connecter.',
      );
    }
    const users = this.firebase.getFirestore().collection('users');
    let userSnapshot = await users.doc(identity.user.id).get();
    if (!userSnapshot.exists) {
      const mapped = await users.where('supabaseUserId', '==', identity.user.id).limit(2).get();
      if (mapped.size > 1) throw new ConflictException('Identité Supabase ambiguë.');
      userSnapshot = mapped.docs[0] ?? userSnapshot;
    }
    if (!userSnapshot.exists && identity.user.email) {
      const matches = await users.where('email', '==', identity.user.email.toLowerCase()).limit(2).get();
      if (matches.size > 1) throw new ConflictException('Plusieurs comptes utilisent cet e-mail.');
      userSnapshot = matches.docs[0] ?? userSnapshot;
    }
    if (!userSnapshot.exists) throw new UnauthorizedException('Aucun profil MediLink associé à ce compte.');
    const user = userSnapshot.data() as User & { supabaseUserId?: string };
    this.assertAccountCanSignIn(user);
    const updates: Partial<User> = {
      lastLoginAt: new Date(),
      updatedAt: new Date(),
      email: identity.user.email ?? user.email,
      emailVerified: true,
    };
    if (identity.user.phone) {
      updates.phone = identity.user.phone;
      updates.phoneVerified = true;
    }
    await userSnapshot.ref.update({ ...updates, supabaseUserId: identity.user.id });

    return {
      user: this.toProfile({ ...user, ...updates }),
      idToken: identity.access_token,
      refreshToken: identity.refresh_token,
      expiresIn: identity.expires_in,
      tokenType: 'Bearer',
    };
  }

  async refreshV2(request: RefreshRequest): Promise<AuthSession> {
    if (
      !request ||
      typeof request !== 'object' ||
      typeof request.refreshToken !== 'string' ||
      request.refreshToken.trim().length === 0
    ) {
      throw new BadRequestException('refreshToken is required');
    }

    return this.refreshSupabaseSession(request.refreshToken);
  }

  async resetPasswordV2(
    request: ResetPasswordRequest,
  ): Promise<{ message: string }> {
    if (!request || typeof request !== 'object') {
      throw new BadRequestException('An email is required');
    }
    const email = this.requireText(request.email, 'email').toLowerCase();

    const webAppUrl = process.env.WEB_APP_URL ?? 'https://medilink-nu-ten.vercel.app';
    let redirectTo: string;
    try {
      const webOrigin = new URL(webAppUrl);
      if (webOrigin.protocol !== 'http:' && webOrigin.protocol !== 'https:') {
        throw new Error('Unsupported Web URL protocol');
      }
      redirectTo = new URL('/reset-password', webOrigin).toString();
    } catch {
      throw new ServiceUnavailableException(
        'WEB_APP_URL doit contenir une URL Web valide pour la récupération du mot de passe.',
      );
    }
    await this.supabaseAuth.sendPasswordReset(email, redirectTo);

    return {
      message: 'If this account exists, a password reset email has been sent.',
    };
  }

  async getProfileV2(
    firebaseUser: Pick<AuthenticatedSupabaseUser, 'uid'>,
  ): Promise<AuthProfileResponse> {
    const user = await this.getStoredUser(firebaseUser.uid);
    const patientSnapshot = await this.firebase
      .getFirestore()
      .collection('patients')
      .doc(firebaseUser.uid)
      .get();
    const patient = patientSnapshot.exists
      ? (patientSnapshot.data() as PatientProfile)
      : null;
    const patientId = patient?.id ?? firebaseUser.uid;
    const addressSnapshot = await this.firebase
      .getFirestore()
      .collection('addresses')
      .where('patientProfileId', '==', patientId)
      .limit(1)
      .get();
    const addressData = addressSnapshot.docs[0]?.data();

    return {
      user: this.toProfile(user),
      patient: {
        id: patient?.id ?? firebaseUser.uid,
        fullName:
          patient?.fullName ?? `${user.firstName} ${user.lastName}`.trim(),
        dateOfBirth: patient?.dateOfBirth ?? null,
        gender: patient?.gender ?? Gender.UNDISCLOSED,
        bloodType: patient?.bloodType ?? BloodType.UNKNOWN,
        verified: false,
        address: addressData
          ? {
              city: String(addressData.city ?? ''),
              district: String(addressData.district ?? ''),
            }
          : null,
      },
    };
  }

  async updateAdminProfileV2(
    uid: string,
    body: UpdateAdminProfileRequest,
  ): Promise<{ user: AuthProfile }> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('Profile data is required');
    }
    const firstName = this.requireText(body.firstName, 'firstName');
    const lastName = this.requireText(body.lastName, 'lastName');
    const phone = this.requireText(body.phone, 'phone');
    if (firstName.length > 80 || lastName.length > 80 || phone.length > 30) {
      throw new BadRequestException('Profile fields exceed maximum length');
    }
    if (!/^[+0-9() .-]{6,30}$/.test(phone)) {
      throw new BadRequestException('Invalid phone number');
    }
    const ref = this.firebase.getFirestore().collection('users').doc(uid);
    await this.firebase.getFirestore().runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) throw new NotFoundException('Account not found');
      const user = snapshot.data() as User;
      if (
        user.role !== AccountRole.ADMIN ||
        user.status !== AccountStatus.ACTIVE
      ) {
        throw new ForbiddenException(
          'Seul un administrateur actif peut modifier ce profil',
        );
      }
      transaction.update(ref, {
        firstName,
        lastName,
        phone,
        updatedAt: new Date(),
      });
    });
    const updated = await this.getStoredUser(uid);
    return { user: this.toProfile(updated) };
  }


  async uploadAdminProfilePhotoV2(
    uid: string,
    file: { originalname: string; mimetype: string; size: number; buffer: Buffer },
  ): Promise<{ photoUrl: string | null }> {
    if (file.mimetype !== 'image/jpeg' || file.size > 2 * 1024 * 1024) {
      throw new BadRequestException('La photo doit être un JPEG de 2 Mo maximum');
    }
    const ref = this.firebase.getFirestore().collection('users').doc(uid);
    const snapshot = await ref.get();
    if (!snapshot.exists) throw new NotFoundException('Compte introuvable');
    const user = snapshot.data() as User;
    if (user.role !== AccountRole.ADMIN || user.status !== AccountStatus.ACTIVE) {
      throw new ForbiddenException('Seul un administrateur actif peut modifier sa photo');
    }
    const url = process.env.SUPABASE_URL?.replace(/\/+$/, '');
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const bucket = process.env.SUPABASE_STORAGE_BUCKET;
    if (!url || !serviceRoleKey || !bucket) {
      throw new ServiceUnavailableException('Configuration de stockage manquante');
    }
    const storagePath = `profile-photos/admin/${uid}/avatar.jpg`;
    const encodedPath = storagePath.split('/').map(encodeURIComponent).join('/');
    const body = new ArrayBuffer(file.buffer.byteLength);
    new Uint8Array(body).set(file.buffer);
    const response = await fetch(
      `${url}/storage/v1/object/${encodeURIComponent(bucket)}/${encodedPath}`,
      {
        method: 'POST',
        headers: {
          apikey: serviceRoleKey,
          Authorization: `Bearer ${serviceRoleKey}`,
          'Content-Type': 'image/jpeg',
          'x-upsert': 'true',
        },
        body,
      },
    );
    if (!response.ok) {
      throw new ServiceUnavailableException('Échec du téléversement de la photo');
    }
    await ref.update({ photoPath: storagePath, updatedAt: new Date() });
    return this.getAdminProfilePhotoV2(uid);
  }

  async getAdminProfilePhotoV2(uid: string): Promise<{ photoUrl: string | null }> {
    const snapshot = await this.firebase.getFirestore().collection('users').doc(uid).get();
    if (!snapshot.exists) throw new NotFoundException('Compte introuvable');
    const user = snapshot.data() as User & { photoPath?: string };
    if (user.role !== AccountRole.ADMIN || user.status !== AccountStatus.ACTIVE) {
      throw new ForbiddenException('Accès réservé à un administrateur actif');
    }
    if (!user.photoPath) return { photoUrl: null };
    const url = process.env.SUPABASE_URL?.replace(/\/+$/, '');
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const bucket = process.env.SUPABASE_STORAGE_BUCKET;
    if (!url || !serviceRoleKey || !bucket) {
      throw new ServiceUnavailableException('Configuration de stockage manquante');
    }
    const encodedPath = user.photoPath.split('/').map(encodeURIComponent).join('/');
    const response = await fetch(
      `${url}/storage/v1/object/sign/${encodeURIComponent(bucket)}/${encodedPath}`,
      {
        method: 'POST',
        headers: {
          apikey: serviceRoleKey,
          Authorization: `Bearer ${serviceRoleKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ expiresIn: 3600 }),
      },
    );
    if (!response.ok) throw new ServiceUnavailableException('Impossible de générer le lien de la photo');
    const payload = (await response.json()) as { signedURL?: string };
    return { photoUrl: payload.signedURL ? `${url}/storage/v1${payload.signedURL}` : null };
  }

  async logoutV2(_firebaseUser: AuthenticatedSupabaseUser, token: string): Promise<{ message: string }> {
    await this.supabaseAuth.signOut(token);
    return { message: 'Supabase session revoked' };
  }
}
