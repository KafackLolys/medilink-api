import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';

export interface SupabaseAuthUser {
  id: string;
  email?: string;
  email_confirmed_at?: string | null;
  phone?: string;
  user_metadata?: Record<string, unknown>;
  identities?: unknown[];
  app_metadata?: {
    provider?: string;
    providers?: string[];
  };
}

export interface SupabaseTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
  user: SupabaseAuthUser;
}

export interface SupabaseSignupResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  user: SupabaseAuthUser;
}

@Injectable()
export class SupabaseAuthService {
  private get configuration(): { url: string; key: string } {
    const url = process.env.SUPABASE_URL?.replace(/\/+$/, '');
    const key = process.env.SUPABASE_PUBLISHABLE_KEY;
    if (!url || !key) {
      throw new ServiceUnavailableException(
        'SUPABASE_URL et SUPABASE_PUBLISHABLE_KEY doivent être configurés pour Supabase Auth.',
      );
    }
    return { url, key };
  }

  isSupabaseAccessToken(token: string): boolean {
    try {
      const payload = JSON.parse(
        Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'),
      ) as { iss?: unknown };
      return (
        typeof payload.iss === 'string' &&
        payload.iss.endsWith('/auth/v1')
      );
    } catch {
      return false;
    }
  }

  async getUser(accessToken: string): Promise<SupabaseAuthUser> {
    const { url, key } = this.configuration;
    let response: Response;
    try {
      response = await fetch(`${url}/auth/v1/user`, {
        headers: {
          apikey: key,
          Authorization: `Bearer ${accessToken}`,
        },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new ServiceUnavailableException(
        'Impossible de joindre Supabase Auth',
      );
    }
    if (response.status === 401 || response.status === 403) {
      throw new UnauthorizedException('Jeton Supabase invalide ou expiré');
    }
    if (!response.ok) {
      throw new ServiceUnavailableException('Supabase Auth est indisponible');
    }
    return (await response.json()) as SupabaseAuthUser;
  }

  async verifyGoogleUser(accessToken: string): Promise<SupabaseAuthUser> {
    const user = await this.getUser(accessToken);
    const providers = user.app_metadata?.providers ?? [];
    if (
      !user.email ||
      !user.email_confirmed_at ||
      (user.app_metadata?.provider !== 'google' &&
        !providers.includes('google'))
    ) {
      throw new UnauthorizedException(
        'Connectez-vous avec Google et confirmez votre adresse e-mail.',
      );
    }
    return user;
  }

  async signInWithPassword(
    email: string,
    password: string,
  ): Promise<SupabaseTokenResponse> {
    const { url, key } = this.configuration;
    const response = await this.request(`${url}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { apikey: key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const payload = await this.readPayload(response);
    if (!response.ok) {
      const message = this.errorMessage(payload);
      if (/email not confirmed|email_not_confirmed/i.test(message)) {
        throw new ForbiddenException('Confirmez votre adresse e-mail avant de vous connecter.');
      }
      if (response.status === 400 || response.status === 401) {
        throw new UnauthorizedException('Adresse e-mail ou mot de passe incorrect.');
      }
      throw new ServiceUnavailableException('La connexion Supabase Auth est indisponible.');
    }
    return payload as unknown as SupabaseTokenResponse;
  }

  async signUp(
    email: string,
    password: string,
    metadata: Record<string, unknown>,
  ): Promise<SupabaseSignupResponse> {
    const { url, key } = this.configuration;
    const response = await this.request(`${url}/auth/v1/signup`, {
      method: 'POST',
      headers: { apikey: key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, data: metadata }),
    });
    const payload = await this.readPayload(response);
    if (!response.ok) {
      const message = this.errorMessage(payload);
      if (response.status === 409 || response.status === 422 || /already registered|already exists/i.test(message)) {
        throw new ConflictException('Un compte d’authentification existe déjà avec cet e-mail. Connectez-vous ou réinitialisez son mot de passe.');
      }
      if (response.status === 400) throw new BadRequestException(message);
      throw new ServiceUnavailableException('La création du compte Supabase Auth est indisponible.');
    }
    const user = (payload.user ?? payload) as SupabaseAuthUser;
    if (Array.isArray(user.identities) && user.identities.length === 0) {
      throw new ConflictException('Un compte Supabase Auth existe déjà avec cet e-mail. Connectez-vous ou réinitialisez son mot de passe.');
    }
    return { ...payload, user } as SupabaseSignupResponse;
  }

  async sendPasswordReset(email: string, redirectTo?: string): Promise<void> {
    const { url, key } = this.configuration;
    const endpoint = new URL(`${url}/auth/v1/recover`);
    if (redirectTo) endpoint.searchParams.set('redirect_to', redirectTo);
    const response = await this.request(endpoint.toString(), {
      method: 'POST',
      headers: { apikey: key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    if (!response.ok) {
      throw new ServiceUnavailableException('Impossible d’envoyer l’e-mail de réinitialisation Supabase.');
    }
  }

  async adminCreateUser(
    email: string,
    password: string,
    metadata: Record<string, unknown>,
  ): Promise<SupabaseAuthUser> {
    const payload = await this.adminRequest('/users', {
      method: 'POST',
      body: JSON.stringify({ email, password, email_confirm: true, user_metadata: metadata }),
    });
    return payload as unknown as SupabaseAuthUser;
  }

  async adminUpdateUser(
    userId: string,
    updates: { email_confirm?: boolean; ban_duration?: string; email?: string; password?: string },
  ): Promise<void> {
    await this.adminRequest(`/users/${encodeURIComponent(userId)}`, {
      method: 'PUT',
      body: JSON.stringify(updates),
    });
  }

  async adminDeleteUser(userId: string): Promise<void> {
    await this.adminRequest(`/users/${encodeURIComponent(userId)}`, { method: 'DELETE' });
  }

  async refresh(refreshToken: string): Promise<SupabaseTokenResponse> {
    const { url, key } = this.configuration;
    const response = await this.request(
      `${url}/auth/v1/token?grant_type=refresh_token`,
      {
          method: 'POST',
          headers: {
            apikey: key,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ refresh_token: refreshToken }),
      },
    );
    if (!response.ok) {
      throw new UnauthorizedException('Session Supabase expirée');
    }
    return (await response.json()) as SupabaseTokenResponse;
  }

  async signOut(accessToken: string): Promise<void> {
    const { url, key } = this.configuration;
    let response: Response;
    try {
      response = await fetch(`${url}/auth/v1/logout`, {
        method: 'POST',
        headers: {
          apikey: key,
          Authorization: `Bearer ${accessToken}`,
        },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new ServiceUnavailableException('Impossible de joindre Supabase Auth');
    }
    if (!response.ok && response.status !== 401) {
      throw new ServiceUnavailableException('La session Supabase n’a pas pu être révoquée');
    }
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
    } catch {
      throw new ServiceUnavailableException('Impossible de joindre Supabase Auth');
    }
  }

  private async readPayload(response: Response): Promise<Record<string, unknown>> {
    try {
      return (await response.json()) as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  private errorMessage(payload: Record<string, unknown>): string {
    return [payload.message, payload.msg, payload.error_description, payload.error]
      .find((value): value is string => typeof value === 'string') ?? '';
  }

  private async adminRequest(path: string, init: RequestInit): Promise<Record<string, unknown>> {
    const url = process.env.SUPABASE_URL?.replace(/\/+$/, '');
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !serviceRoleKey) {
      throw new ServiceUnavailableException('SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY sont requis pour administrer les comptes.');
    }
    const response = await this.request(`${url}/auth/v1/admin${path}`, {
      ...init,
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        'Content-Type': 'application/json',
        ...init.headers,
      },
    });
    const payload = response.status === 204 ? {} : await this.readPayload(response);
    if (!response.ok) {
      const message = this.errorMessage(payload);
      if (response.status === 404) throw new ConflictException('Compte Supabase introuvable.');
      if (response.status === 409 || response.status === 422) throw new ConflictException(message || 'Un compte avec cet e-mail existe déjà.');
      if (response.status === 400) throw new BadRequestException(message || 'Supabase a rejeté les données du compte.');
      throw new ServiceUnavailableException('L’administration Supabase Auth est indisponible.');
    }
    return payload;
  }
}
