import { ConnectedSocket, MessageBody, OnGatewayConnection, OnGatewayDisconnect, SubscribeMessage, WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import { AccountStatus, type User } from '../interfaces/database';
import { FirebaseService } from '../firebase/firebase.service';
import { SupabaseAuthService } from '../firebase/supabase-auth.service';
import { MessagesService } from './messages.service';

type AuthenticatedSocket = Socket & { data: { userId?: string } };

@WebSocketGateway({ cors: { origin: true, credentials: true }, transports: ['websocket', 'polling'] })
export class MessagesGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer() server!: Server;
  constructor(
    private readonly firebase: FirebaseService,
    private readonly supabaseAuth: SupabaseAuthService,
    private readonly messages: MessagesService,
  ) { }

  async handleConnection(client: AuthenticatedSocket): Promise<void> {
    try {
      const token = client.handshake.auth?.token;
      if (typeof token !== 'string' || !token.trim()) { client.disconnect(true); return; }
      let userId: string;
      {
        const identity = await this.supabaseAuth.getUser(token);
        const users = this.firebase.getFirestore().collection('users');
        let snapshot = await users.doc(identity.id).get();
        if (!snapshot.exists) {
          const mapped = await users.where('supabaseUserId', '==', identity.id).limit(2).get();
          if (mapped.size > 1) { client.disconnect(true); return; }
          snapshot = mapped.docs[0] ?? snapshot;
        }
        if (!snapshot.exists && identity.email) {
          const matches = await users.where('email', '==', identity.email.toLowerCase()).limit(2).get();
          if (matches.size > 1) { client.disconnect(true); return; }
          snapshot = matches.docs[0] ?? snapshot;
        }
        if (!snapshot.exists) { client.disconnect(true); return; }
        const appUser = snapshot.data() as User & { supabaseUserId?: string };
        userId = appUser.id;
        if (appUser.supabaseUserId !== identity.id) await snapshot.ref.update({ supabaseUserId: identity.id });
      }
      const snapshot = await this.firebase.getFirestore().collection('users').doc(userId).get();
      if (!snapshot.exists) { client.disconnect(true); return; }
      const user = snapshot.data() as User;
      if (user.status === AccountStatus.SUSPENDED || user.status === AccountStatus.DELETED) { client.disconnect(true); return; }
      client.data.userId = userId;
      await client.join(this.userRoom(userId));
      client.emit('connection:ready', { userId });
    } catch { client.disconnect(true); }
  }

  handleDisconnect(_client: AuthenticatedSocket): void { }

  @SubscribeMessage('conversation:join')
  async joinConversation(@ConnectedSocket() client: AuthenticatedSocket, @MessageBody() body: { conversationId?: unknown }): Promise<{ joined: boolean }> {
    const userId = client.data.userId;
    const id = body?.conversationId;
    if (!userId || typeof id !== 'string' || !id) return { joined: false };
    try {
      await this.messages.getConversationParticipants(userId, id);
      await client.join(this.conversationRoom(id));
      return { joined: true };
    } catch {
      client.emit('conversation:error', { conversationId: id, message: 'Accès à cette conversation refusé' });
      return { joined: false };
    }
  }

  @SubscribeMessage('conversation:leave')
  async leaveConversation(@ConnectedSocket() client: AuthenticatedSocket, @MessageBody() body: { conversationId?: unknown }): Promise<{ left: boolean }> {
    const id = body?.conversationId;
    if (typeof id !== 'string' || !id) return { left: false };
    await client.leave(this.conversationRoom(id));
    return { left: true };
  }

  publishNewMessage(conversationId: string, message: { id: string; senderUserId: string; body: string; sentAt: string; readAt: string | null }, recipientUserId: string, unreadCount: number): void {
    this.server.to(this.conversationRoom(conversationId)).emit('message:new', { conversationId, message });
    this.server.to(this.userRoom(recipientUserId)).emit('conversation:updated', { conversationId, preview: message.body, lastMessageAt: message.sentAt, unreadCount });
  }

  publishConversationRead(conversationId: string, readerUserId: string, readAt: string): void {
    this.server.to(this.conversationRoom(conversationId)).emit('message:read', { conversationId, readerUserId, readAt });
    this.server.to(this.userRoom(readerUserId)).emit('conversation:read', { conversationId, readerUserId, readAt, unreadCount: 0 });
  }

  private conversationRoom(id: string): string { return `conversation:${id}`; }
  private userRoom(id: string): string { return `user:${id}`; }
}
