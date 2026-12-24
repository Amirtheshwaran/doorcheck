import http from "node:http";
import serverlessExpress from "@codegenie/serverless-express";

const TEXT = /^(text\/|application\/(json|javascript|xml))/;

/**
 * Serve an app the way Lambda does: each request becomes an API Gateway event
 * and goes through serverless-express. A plain `app.listen()` is more forgiving.
 * On Lambda, a body nobody has started to read is gone once the app first waits.
 */
export function listen(app) {
  const handler = serverlessExpress({ app });
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const { pathname, search } = new URL(req.url, "http://localhost");
    const { cookie, ...headers } = req.headers;
    const isBase64Encoded = body.length > 0 && !TEXT.test(headers["content-type"] ?? "");
    const event = {
      version: "2.0",
      routeKey: "$default",
      rawPath: pathname,
      rawQueryString: search.slice(1),
      ...(cookie && { cookies: cookie.split("; ") }),
      headers,
      requestContext: {
        stage: "$default",
        http: { method: req.method, path: pathname, protocol: "HTTP/1.1", sourceIp: req.socket.remoteAddress },
      },
      ...(body.length > 0 && { body: body.toString(isBase64Encoded ? "base64" : "utf8") }),
      isBase64Encoded,
    };
    try {
      const answer = await handler(event, {}, () => {});
      for (const [name, value] of Object.entries(answer.headers ?? {})) res.setHeader(name, value);
      if (answer.cookies?.length) res.setHeader("Set-Cookie", answer.cookies);
      res.statusCode = answer.statusCode;
      res.end(Buffer.from(answer.body ?? "", answer.isBase64Encoded ? "base64" : "utf8"));
    } catch {
      res.statusCode = 502; // what API Gateway answers when the function fails
      res.end();
    }
  });
  return server.listen(0, "127.0.0.1");
}
