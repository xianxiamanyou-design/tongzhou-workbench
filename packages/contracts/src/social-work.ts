import type { Project, SourceSnapshot } from './index.js';
export interface ProjectUserInvitation { id:string; projectId:string; fromUserId:string; toUserId:string; state:'pending'|'accepted'|'rejected'|'cancelled'; createdAt:string; expiresAt:string; decidedAt?:string; clientId:string }
export interface ProjectUserInvitationView extends ProjectUserInvitation { projectName:string; fromName:string; toName:string; disclosure:string }
export interface SocialWorkInput { mode:'new'|'existing'; projectId?:string; name?:string; description?:string; userIds:string[]; conversationId?:string; messageIds?:string[]; attachmentIds?:string[]; shareCard?:boolean }
export interface SocialWorkPreviewView { id:string; projectName:string; collaborators:{id:string;name:string}[]; disclosure:string; privateProject:boolean; source?:{name:string;content:string;hash:string}; expiresAt:string }
export interface SocialWorkResult { project:Project; invitations:ProjectUserInvitationView[]; source?:SourceSnapshot }
