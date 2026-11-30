import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  HttpException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { AccountStatus, type User } from '../interfaces/database';
import { FirebaseService } from '../firebase/firebase.service';
import { SupabaseAuthService } from '../firebase/supabase-auth.service';
import type { AuthenticatedRequest } from './authenticated-request.interface';

@Injectable()
export class FirebaseAuthGuard implements CanActivate {
  constructor(
    private readonly firebase: FirebaseService,
    private readonly supabaseAuth: SupabaseAuthService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context
      .switchToHttp()
      .getRequest<Request & Partial<AuthenticatedRequest>>();
    const authorization = request.headers.authorization;

    if (!authorization?.startsWith('Bearer ')) {
      throw new UnauthorizedException('Jeton Supabase Bearer requis');
    }

    const idToken = authorization.slice('Bearer '.length).trim();
    if (!idToken) {
      throw new UnauthorizedException('Jeton Supabase Bearer requis');
    }
    try {
      const identity = await this.supabaseAuth.getUser(idToken);
      const users = this.firebase.getFirestore().collection('users');
      let userSnapshot = await users.doc(identity.id).get();
      if (!userSnapshot.exists) {
        const mapped = await users
          .where('supabaseUserId', '==', identity.id)
          .limit(2)
          .get();
        if (mapped.size > 1) {
          throw new UnauthorizedException('Identité Supabase ambiguë');
        }
        userSnapshot = mapped.docs[0] ?? userSnapshot;
      }
      if (!userSnapshot.exists && identity.email) {
        const emailMatches = await users
          .where('email', '==', identity.email.toLowerCase())
          .limit(2)
          .get();
        if (emailMatches.size > 1) {
          throw new UnauthorizedException('Adresse de compte ambiguë');
        }
        userSnapshot = emailMatches.docs[0] ?? userSnapshot;
      }
      if (!userSnapshot.exists) {
        throw new UnauthorizedException("Compte d'application introuvable");
      }
      const appUser = userSnapshot.data() as User & {
        supabaseUserId?: string;
      };
      if (appUser.supabaseUserId !== identity.id) {
        await userSnapshot.ref.update({ supabaseUserId: identity.id });
      }
      request.firebaseUser = {
        uid: appUser.id,
        email: identity.email,
        email_verified: Boolean(identity.email_confirmed_at),
        phone_number: identity.phone,
      };
      request.authToken = idToken;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new UnauthorizedException('Jeton Supabase invalide ou expiré');
    }

    const userSnapshot = await this.firebase
      .getFirestore()
      .collection('users')
      .doc(request.firebaseUser.uid)
      .get();
    if (!userSnapshot.exists) {
      throw new UnauthorizedException('Compte d\'application introuvable');
    }

    const user = userSnapshot.data() as User;
    if (
      user.status === AccountStatus.SUSPENDED ||
      user.status === AccountStatus.DELETED
    ) {
      throw new ForbiddenException('Ce compte n\'est pas actif');
    }

    return true;
  }
}
