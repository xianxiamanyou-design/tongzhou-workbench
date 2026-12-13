import type { AgentConnection, ModelOption } from "./index.js";

export interface ApiCheckResult {
  status: "passed" | "limited" | "failed";
  category:
    | "catalog"
    | "authentication"
    | "permission"
    | "balance"
    | "rate_limit"
    | "endpoint"
    | "network"
    | "format"
    | "simulation";
  message: string;
  checkedAt: string;
  models: ModelOption[];
  authentication: "accepted" | "rejected" | "unknown";
  receipt?: string;
}
export interface ApiManagement {
  revision: number;
  catalog: ModelOption[];
  selectedModelIds?: string[];
  lastCheck?: ApiCheckResult;
  creationRequestId?: string;
}
export type ManagedApiConnection = AgentConnection & {
  apiManagement?: ApiManagement;
};
