export type AgentMemoryType = 'fact' | 'preference' | 'decision' | 'context';

export type AgentMemorySource = 'conversation' | 'meeting' | 'user_explicit';

export interface AgentMemory {
  id: string;
  userId: string;
  organizationId: string;
  type: AgentMemoryType;
  content: string;
  source: AgentMemorySource;
  confidence: number;
  expiresAt?: string;
  createdAt: string;
  lastReferencedAt: string;
}

export interface AgentMemoryUserContext {
  recentTasks: string[];
  recentMeetings: string[];
  preferredChannels: string[];
  preferredProjects: string[];
  workPatterns: string[];
}

export interface AgentMemoryStoreRequest {
  userId: string;
  organizationId: string;
  conversationId?: string;
  memories: AgentMemory[];
}
