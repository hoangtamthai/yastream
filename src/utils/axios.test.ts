import http from "http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { axiosGet, axiosHead, axiosPost } from "./axios.js";

describe("axios HTTP wrapper", () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/ok") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/missing") {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("not found");
        return;
      }
      if (req.url === "/echo" && req.method === "POST") {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ received: body }));
        });
        return;
      }
      res.writeHead(400);
      res.end();
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind local test server");
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it("performs GET requests and parses JSON responses", async () => {
    const data = await axiosGet<{ ok: boolean }>(`${baseUrl}/ok`);
    expect(data).toEqual({ ok: true });
  });

  it("returns null on 404 without retrying endlessly", async () => {
    const data = await axiosGet(`${baseUrl}/missing`);
    expect(data).toBeNull();
  });

  it("returns true/false from axiosHead based on reachability", async () => {
    expect(await axiosHead(`${baseUrl}/ok`)).toBe(true);
    expect(await axiosHead(`${baseUrl}/missing`)).toBe(false);
  });

  it("performs POST requests and returns parsed body", async () => {
    const data = await axiosPost<{ received: string }>(
      `${baseUrl}/echo`,
      "hello=world",
    );
    expect(data).toEqual({ received: "hello=world" });
  });
});
