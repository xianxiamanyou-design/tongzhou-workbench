import type { FastifyInstance } from "fastify";
import type { Collab } from "./collab.js";
import type { Connections } from "./connections.js";
import { WorkConversations } from "./work-conversations.js";
import { TaskManager } from "./task-management.js";
export function workConversationRoutes(
  app: FastifyInstance,
  collab: Collab,
  connections: Connections,
  actor: (req: any) => string,
) {
  const work = new WorkConversations(collab, connections),
    key = (req: any) => req.params.id;
  const management = new TaskManager(collab);
  app.get("/api/task-management", async req => management.list(actor(req)));
  app.post("/api/tasks/:id/manage", async req => management.update(key(req), actor(req), req.body));
  app.get("/api/projects/:id/work-access", async (req) =>
    work.access(key(req), actor(req)),
  );
  app.post("/api/projects/:id/work-access", async (req) =>
    work.updateAccess(key(req), actor(req), req.body),
  );
  app.get("/api/projects/:id/work-models", async (req) =>
    work.catalog(key(req), actor(req)),
  );
  app.post("/api/projects/:id/work-model-order", async (req) =>
    work.setOrder(key(req), actor(req), req.body),
  );
  app.get("/api/projects/:id/work-conversations", async (req) =>
    work.list(key(req), actor(req)),
  );
  app.post("/api/projects/:id/work-conversations", async (req) =>
    work.create(key(req), actor(req), req.body),
  );
  app.get("/api/work-conversations/:id", async (req) =>
    work.detail(key(req), actor(req)),
  );
  app.post("/api/work-conversations/:id/turns", async (req) =>
    work.prepare(key(req), actor(req), req.body),
  );
  app.post("/api/record-copy/preview", async (req) =>
    work.quotePreview(actor(req), req.body),
  );
  app.post("/api/record-copy", async (req) =>
    work.copyQuote(actor(req), req.body),
  );
}
