/** Independent social contracts. Profiles intentionally exclude authentication data. */
export interface SocialProfile {
  id: string;
  userId: string;
  tongzhouId: string;
  nickname: string;
  createdAt: string;
}
export interface SocialFriendRequest {
  id: string;
  fromUserId: string;
  toUserId: string;
  clientId: string;
  inputHash: string;
  state: "pending" | "accepted" | "rejected" | "cancelled";
  createdAt: string;
  decidedAt?: string;
}
export interface SocialFriendRequestView extends SocialFriendRequest {
  from: SocialProfile;
  to: SocialProfile;
}
export interface SocialFriendship {
  id: string;
  userIds: [string, string];
  createdAt: string;
  removedAt?: string;
}
export interface SocialBlock {
  id: string;
  userId: string;
  targetUserId: string;
  createdAt: string;
}
export interface SocialFriends {
  friends: SocialProfile[];
  incoming: SocialFriendRequestView[];
  outgoing: SocialFriendRequestView[];
  blocked: SocialProfile[];
}
export interface SocialConversation {
  id: string;
  kind: "direct" | "group";
  title: string;
  ownerId: string;
  userIds?: [string, string];
  createdAt: string;
  lastSeq: number;
  clientId: string;
  inputHash: string;
  dissolvedAt?: string;
}
export interface SocialMembership {
  id: string;
  conversationId: string;
  userId: string;
  role: "owner" | "admin" | "member";
  joinedAt: string;
  joinedSeq: number;
  leftAt?: string;
}
export interface SocialMembershipView extends SocialMembership {
  profile: SocialProfile;
  history: "since-join" | "all";
  historyRequest?: SocialHistoryRequest;
}
export interface SocialRead {
  id: string;
  conversationId: string;
  userId: string;
  membershipId: string;
  seq: number;
}
export interface SocialPreference {
  id: string;
  conversationId: string;
  userId: string;
  muted: boolean;
}
export interface SocialInvitation {
  id: string;
  conversationId: string;
  fromUserId: string;
  toUserId: string;
  clientId: string;
  inputHash: string;
  state: "pending" | "accepted" | "rejected" | "cancelled";
  createdAt: string;
  decidedAt?: string;
}
export interface SocialInvitationView extends SocialInvitation {
  title: string;
  from: SocialProfile;
  to: SocialProfile;
}
export interface SocialHistoryRequest {
  id: string;
  conversationId: string;
  membershipId: string;
  userId: string;
  state: "pending" | "approved" | "rejected" | "cancelled";
  createdAt: string;
  decidedAt?: string;
  decidedById?: string;
}
export interface SocialHistoryGrant {
  id: string;
  conversationId: string;
  membershipId: string;
  userId: string;
  grantedById: string;
  createdAt: string;
  revokedAt?: string;
}
export interface SocialWorkCard {
  kind: "project" | "task" | "version";
  projectId: string;
  taskId?: string;
  versionId?: string;
  title: string;
}
export interface SocialAttachmentView {
  id: string;
  name: string;
  size: number;
  mime: string;
  hash?: string;
  downloadUrl: string;
  thumbnailUrl?: string;
  kind?: "image" | "file";
}
export interface SocialMessage {
  id: string;
  conversationId: string;
  membershipId: string;
  authorId: string;
  clientId: string;
  inputHash: string;
  seq: number;
  text: string;
  replyToId?: string;
  attachmentIds: string[];
  workCard?: SocialWorkCard;
  createdAt: string;
}
export interface SocialMessageView {
  id: string;
  conversationId: string;
  seq: number;
  author: SocialProfile;
  text: string;
  createdAt: string;
  clientId: string;
  reply?: {
    id?: string;
    hidden: boolean;
    text?: string;
    author?: SocialProfile;
  };
  attachments: SocialAttachmentView[];
  workCard?: SocialWorkCard;
}
export interface SocialConversationView extends SocialConversation {
  membership: SocialMembershipView;
  members: SocialMembershipView[];
  muted: boolean;
  unread: number;
  canSend: boolean;
  lastMessage?: SocialMessageView;
}
export interface SocialMessages {
  items: SocialMessageView[];
  hasMore: boolean;
}
