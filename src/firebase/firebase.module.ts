import { Module } from '@nestjs/common';
import { FirebaseService } from './firebase.service';
import { SupabaseAuthService } from './supabase-auth.service';

@Module({
  providers: [FirebaseService, SupabaseAuthService],
  exports: [FirebaseService, SupabaseAuthService],
})
export class FirebaseModule {}
