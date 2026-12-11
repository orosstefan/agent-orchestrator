import { createReadStream } from "node:fs";
import { createServer } from "node:http";

const page = new URL("./index.html", import.meta.url);
const server = createServer((request, response) => {
  if (request.url !== "/") {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  createReadStream(page).pipe(response);
});
server.listen(Number(process.env.PORT ?? 3000), "127.0.0.1", () => {
  console.log(`Todo page at http://127.0.0.1:${server.address().port}/`);
});
