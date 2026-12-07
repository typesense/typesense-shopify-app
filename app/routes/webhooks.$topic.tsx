import type { ActionFunctionArgs } from "react-router";
import { app } from "../services.server";
import { authenticate, sessionStorage } from "../shopify.server";

const dropSessions = async (shop: string) => {
  const sessions = await sessionStorage.findSessionsByShop(shop);
  await sessionStorage.deleteSessions(sessions.map((s) => s.id));
};

// shopify gives a delivery 5 seconds. slow work waits in a refetch window or runs as a task
export const action = async ({ request }: ActionFunctionArgs) => {
  // ids are read from the text, the template's parse loses digits past 2^53
  const body = await request.clone().text();
  const { shop, topic, webhookId, payload, session } = await authenticate.webhook(request);

  // sessions belong to the template. an admin page load without one runs afterAuth, whose startup steps publish to a
  // new installation. they go before the work, for a reinstall that loads during it, and after, as a removal refuses
  // those steps
  const uninstalled = topic === "APP_UNINSTALLED";
  if (uninstalled) {
    await dropSessions(shop);
  }
  const received = await app.webhooks.receive({ topic, webhookId, body });
  if (uninstalled) {
    await dropSessions(shop);
  }
  if (received.isErr()) {
    return new Response(null, { status: 500 });
  }
  if (topic === "APP_SCOPES_UPDATE" && session !== undefined && Array.isArray(payload.current)) {
    session.scope = payload.current.map(String).join(",");
    await sessionStorage.storeSession(session);
  }
  return new Response();
};
