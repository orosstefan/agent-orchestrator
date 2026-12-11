import { createServer, type IncomingMessage } from "node:http";
import { handleApi } from "./api.ts";
import { renderPage } from "./page.ts";
import { createTaskStore } from "./tasks.ts";

const readBody = async (request: IncomingMessage) => {
  let text = "";
  for await (const chunk of request) text += chunk;
  return text;
};

/** Serves the page at / and the JSON API under /api. */
export const startServer = (port: number) => {
  const store = createTaskStore();
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.pathname.startsWith("/api/")) {
        const text = await readBody(request);
        const reply = handleApi(
          store,
          request.method ?? "GET",
          url.pathname,
          text ? JSON.parse(text) : null,
        );
        response.writeHead(reply.status, { "content-type": "application/json" });
        response.end(JSON.stringify(reply.body));
      } else if (url.pathname === "/" && request.method === "GET") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end(renderPage(store.list()));
      } else if (url.pathname === "/tasks" && request.method === "POST") {
        store.add(new URLSearchParams(await readBody(request)).get("title"));
        response.writeHead(303, { location: "/" });
        response.end();
      } else {
        response.writeHead(404);
        response.end();
      }
    } catch {
      response.writeHead(500);
      response.end();
    }
  });
  server.listen(port, () => console.log(`Listening on http://localhost:${port}`));
  return server;
};

if (import.meta.main) startServer(Number(process.env.PORT ?? 3000));
