import type { ActionFunctionArgs } from "react-router";
import { app } from "../services.server";
import { authenticate, sessionStorage } from "../shopify.server";

// shopify gives a delivery 5 seconds. slow work waits in a refetch window or runs as a task
export const action = async ({ request }: ActionFunctionArgs) => {
  // ids are read from the text, the template's parse loses digits past 2^53
  const body = await request.clone().text();
  const { shop, topic, webhookId, payload, session } = await authenticate.webhook(request);

  const received = await app.webhooks.receive({ topic, webhookId, body });
  if (received.isErr()) {
    return new Response(null, { status: 500 });
  }

  // sessions belong to the template
  if (topic === "APP_UNINSTALLED") {
    const sessions = await sessionStorage.findSessionsByShop(shop);
    await sessionStorage.deleteSessions(sessions.map((s) => s.id));
  }
  if (topic === "APP_SCOPES_UPDATE" && session !== undefined && Array.isArray(payload.current)) {
    session.scope = payload.current.map(String).join(",");
    await sessionStorage.storeSession(session);
  }
  return new Response();
};
