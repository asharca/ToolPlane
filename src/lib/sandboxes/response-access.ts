import "server-only";

/** Hold access through the response body, including disconnects during backpressure. */
export async function withSandboxResponseLifetime(
  signal: AbortSignal,
  release: () => void,
  operation: () => Promise<Response>,
): Promise<Response> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    signal.removeEventListener("abort", abort);
    release();
  };
  const abort = () => {
    finish();
    void reader?.cancel(signal.reason).catch(() => undefined);
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    const response = await operation();
    if (!response.body) {
      finish();
      return response;
    }
    reader = response.body.getReader();
    const upstream = reader;
    if (signal.aborted) {
      // The operation may have produced its body after the abort listener ran.
      void upstream.cancel(signal.reason).catch(() => undefined);
      return new Response(null, response);
    }
    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const chunk = await upstream.read();
            if (chunk.done || signal.aborted) {
              finish();
              controller.close();
            } else controller.enqueue(chunk.value);
          } catch (error) {
            finish();
            controller.error(error);
          }
        },
        cancel(reason) {
          finish();
          return upstream.cancel(reason);
        },
      }),
      response,
    );
  } catch (error) {
    finish();
    throw error;
  }
}
