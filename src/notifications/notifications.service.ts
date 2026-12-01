import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { AuthenticatedSupabaseUser } from '../auth/authenticated-request.interface';
import {
  type MulticastMessage,
  type BatchResponse,