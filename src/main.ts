// Entry point for bunny.net Edge Scripting (standalone script).
import * as BunnySDK from "@bunny.net/edgescript-sdk";
import { handle } from "./proxy.ts";

BunnySDK.net.http.serve((request: Request): Promise<Response> =>
  handle(request, {
    env: (key) => Deno.env.get(key),
    fetch: (input, init) => fetch(input, init),
  })
);
