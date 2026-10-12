import type { ActionFunctionArgs } from "react-router";
import { authenticate, sessionStorage } from "../shopify.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload, session } = await authenticate.webhook(request);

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
