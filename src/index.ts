import { NightSessionDO } from "./do/NightSessionDO";
import type { ErrorCode, WorkerEnv } from "./types";
import { canonicalStringify } from "./utils/canonical";
import { validateRawEvent } from "./validation";

export { NightSessionDO };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

function errorResponse(status: number, code: ErrorCode): Response {
  return jsonResponse({ error: code }, status);
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse({ status: "ok" }, 200);
    }

    if (request.method === "POST" && url.pathname === "/decide") {
      let rawBody: unknown;
      try {
        rawBody = await request.json();
      } catch {
        return errorResponse(400, "MALFORMED_JSON");
      }

      const validation = validateRawEvent(rawBody);
      if (!validation.ok) {
        return errorResponse(validation.status, validation.error);
      }

      const event = validation.event;
      const canonicalPayload = canonicalStringify(event);
      const stub = env.NIGHT_SESSION.getByName(event.session_id);
      const result = await stub.decide(event, canonicalPayload);

      return jsonResponse(result.body, result.status);
    }

    return jsonResponse({ error: "NOT_FOUND" }, 404);
  },
};
