// Stands in for the platform SDK when the built bundle is smoke-tested: it
// keeps the request handler the bundle registers instead of starting a server.
type Handler = (request: Request) => Response | Promise<Response>;

export const net = {
  http: {
    serve(handler: Handler) {
      (globalThis as { __handler?: Handler }).__handler = handler;
    },
  },
};
