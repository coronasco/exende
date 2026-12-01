// Test-only fetch transport for environments that deny loopback listeners.
// Requests reach the same fixtures as the HTTP path. MCP traffic stays on stdio.
const pending = new Map();
let nextId = 0;
process.on('message', ({ id, response }) => {
  const resolve = pending.get(id);
  pending.delete(id);
  resolve(new Response(response.body, { status: response.status, headers: response.headers }));
});

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  request.signal.throwIfAborted();
  const body = await request.text();
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    process.send({ id, request: {
      method: request.method, url: request.url, headers: Object.fromEntries(request.headers), body,
    } }, (error) => {
      if (!error) return;
      pending.delete(id);
      reject(error);
    });
  });
};
