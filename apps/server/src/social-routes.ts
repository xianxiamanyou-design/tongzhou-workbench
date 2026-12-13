import type { FastifyInstance } from "fastify";
import { Social } from "./social.js";

/** Uses the application's existing authenticated session and CSRF hooks. */
export function socialRoutes(
  app: FastifyInstance,
  social: Social,
  actor: (req: any) => string,
  // Standalone routes retain their original cookie contract. The full app
  // supplies its profile-bound session lookup, including local trial scopes.
  sessionActor: (req: any) => string | undefined = (req) =>
    social.auth.session(req.cookies?.relay_session)?.user.id,
) {
  const key = (req: any) => req.params.id;
  const streams = new Set<() => void>();
  app.addHook("onClose", async () => {
    for (const end of streams) end();
    streams.clear();
  });
  app.get("/api/social/profile", async (req) => social.profile(actor(req)));
  app.post("/api/social/profile", async (req) =>
    social.updateProfile(actor(req), req.body),
  );
  app.get("/api/social/profiles/:tongzhouId", async (req) =>
    social.findProfile(actor(req), (req.params as any).tongzhouId),
  );
  app.get("/api/social/friends", async (req) => social.friends(actor(req)));
  app.post("/api/social/friend-requests", async (req) =>
    social.createFriendRequest(actor(req), req.body),
  );
  for (const action of ["accept", "reject", "cancel"] as const)
    app.post(`/api/social/friend-requests/:id/${action}`, async (req) =>
      social.decideFriendRequest(key(req), actor(req), action),
    );
  app.post("/api/social/friends/:userId/remove", async (req) =>
    social.removeFriend(actor(req), (req.params as any).userId),
  );
  for (const action of ["add", "remove"] as const)
    app.post(`/api/social/blocks/:userId/${action}`, async (req) =>
      social.setBlock(actor(req), (req.params as any).userId, action === "add"),
    );
  app.get("/api/social/conversations", async (req) =>
    social.conversations(actor(req)),
  );
  app.post("/api/social/conversations", async (req) =>
    social.createConversation(actor(req), req.body),
  );
  app.get("/api/social/conversations/:id", async (req) =>
    social.detail(key(req), actor(req)),
  );
  app.get("/api/social/conversations/:id/messages", async (req) =>
    social.messages(key(req), actor(req), req.query),
  );
  app.post("/api/social/conversations/:id/messages", async (req) =>
    social.sendMessage(key(req), actor(req), req.body),
  );
  app.get("/api/social/conversations/:id/members", async (req) =>
    social.members(key(req), actor(req)),
  );
  app.post("/api/social/conversations/:id/read", async (req) =>
    social.read(key(req), actor(req), req.body),
  );
  app.post("/api/social/conversations/:id/preferences", async (req) =>
    social.preferences(key(req), actor(req), req.body),
  );
  app.get("/api/social/invitations", async (req) =>
    social.invitations(actor(req)),
  );
  app.post("/api/social/conversations/:id/invitations", async (req) =>
    social.invite(key(req), actor(req), req.body),
  );
  for (const action of ["accept", "reject", "cancel"] as const)
    app.post(`/api/social/invitations/:id/${action}`, async (req) =>
      social.decideInvitation(key(req), actor(req), action),
    );
  app.post("/api/social/conversations/:id/members/:userId/role", async (req) =>
    social.setRole(key(req), actor(req), (req.params as any).userId, req.body),
  );
  app.post(
    "/api/social/conversations/:id/members/:userId/remove",
    async (req) =>
      social.removeMember(key(req), actor(req), (req.params as any).userId),
  );
  app.post("/api/social/conversations/:id/transfer", async (req) =>
    social.transfer(key(req), actor(req), req.body),
  );
  app.post("/api/social/conversations/:id/leave", async (req) =>
    social.leave(key(req), actor(req)),
  );
  app.post("/api/social/conversations/:id/dissolve", async (req) =>
    social.dissolve(key(req), actor(req)),
  );
  app.get("/api/social/conversations/:id/history-requests", async (req) =>
    social.historyRequests(key(req), actor(req)),
  );
  app.post("/api/social/conversations/:id/history-requests", async (req) =>
    social.requestHistory(key(req), actor(req)),
  );
  for (const action of ["approve", "reject", "cancel"] as const)
    app.post(
      `/api/social/conversations/:id/history-requests/:requestId/${action}`,
      async (req) =>
        social.decideHistory(
          key(req),
          (req.params as any).requestId,
          actor(req),
          action,
        ),
    );
  for (const action of ["grant", "revoke"] as const)
    app.post(
      `/api/social/conversations/:id/members/:userId/history/${action}`,
      async (req) =>
        social.setHistory(
          key(req),
          actor(req),
          (req.params as any).userId,
          action === "grant",
        ),
    );
  app.get("/api/social/events", async (req, reply) => {
    const user = actor(req);
    reply.hijack();
    for (const [name, value] of Object.entries(reply.getHeaders()))
      if (value !== undefined) reply.raw.setHeader(name, value);
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const alive = () => sessionActor(req) === user;
    const send = (event: { userId: string }) => {
      if (!alive()) {
        reply.raw.end();
        return;
      }
      if (event.userId === user)
        reply.raw.write("event: refresh\ndata: {}\n\n");
    };
    const timer = setInterval(() => {
      if (!alive()) reply.raw.end();
      else reply.raw.write(": heartbeat\n\n");
    }, 15000);
    const end = () => {
      reply.raw.end();
      close();
    };
    const close = () => {
      clearInterval(timer);
      social.bus.off("social-event", send);
      social.bus.off("access-changed", accessChanged);
      streams.delete(end);
    };
    const accessChanged = (event: { userId: string }) => {
      if (event.userId === user && !alive()) reply.raw.end();
    };
    social.bus.on("social-event", send);
    social.bus.on("access-changed", accessChanged);
    reply.raw.on("close", close);
    req.raw.on("close", close);
    streams.add(end);
    reply.raw.write("event: refresh\ndata: {}\n\n");
  });
}
