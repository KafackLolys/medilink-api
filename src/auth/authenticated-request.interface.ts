import type { Request } from 'express';

export interface AuthenticatedSupabaseUser {
  uid: string;
  email?: string;
  email_verified?: boolean;
  phone_number?: string;
}

export interface AuthenticatedRequest extends Request {
  firebaseUser: AuthenticatedSupabaseUser;
  authToken: string;
}
