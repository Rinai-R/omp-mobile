// Six 32 KiB base64 parts occupy about 256 KiB once wrapped in relay frames.
// The receiver advances this window as it drains the link. A socket's local
// bufferedAmount misses bytes already in the kernel or at the relay server.
const WINDOW_BYTES = 192 * 1024;
const ACK_TIMEOUT_MS = 30_000;
const SHORT_BURST = 4;

/** One scheduler per ordered, encrypted connection, before encoding and encryption. */
export class TunnelScheduler {
  #send;
  #onStall;
  #short = new Map();
  #bulk = new Map();
  #sending = false;
  #burst = 0;
  #sent = 0;
  #acked = 0;
  #timer;

  constructor(send, onStall) {
    this.#send = send;
    this.#onStall = onStall;
  }

  // The router queues only the next part of each handle. Keep FIFO order
  // within each class, including when a stream resumes after being paused.
  push(handle, part) {
    const short = part.done || (part.text !== undefined && part.text.length <= 1024);
    const queue = short ? this.#short : this.#bulk;
    const cost = !short && handle.flow ? part.data?.length ?? Buffer.byteLength(part.text) : 0;
    const { promise, resolve } = Promise.withResolvers();
    queue.set(handle, { handle, part, cost, resolve });
    void this.#drain();
    return promise;
  }

  cancel(handle) {
    for (const queue of [this.#short, this.#bulk]) {
      const item = queue.get(handle);
      if (!item) continue;
      queue.delete(handle);
      item.resolve();
      void this.#drain();
    }
    // Already transmitted parts still occupy space until the phone sees them.
  }

  acknowledge(upto) {
    if (!Number.isSafeInteger(upto) || upto <= 0 || upto > this.#sent) return false;
    if (upto > this.#acked) {
      this.#acked = upto;
      clearTimeout(this.#timer);
      this.#timer = undefined;
      if (this.#sent > upto) this.#watch();
      void this.#drain();
    }
    return true;
  }

  #watch() {
    this.#timer ??= setTimeout(this.#onStall, ACK_TIMEOUT_MS);
    this.#timer.unref?.();
  }

  close() {
    clearTimeout(this.#timer);
    this.#acked = this.#sent;
    for (const queue of [this.#short, this.#bulk]) {
      for (const item of queue.values()) item.resolve();
      queue.clear();
    }
  }

  async #drain() {
    if (this.#sending) return;
    this.#sending = true;
    try {
      while (this.#short.size || this.#bulk.size) {
        const next = this.#bulk.values().next().value;
        const canSend = next && this.#sent - this.#acked + next.cost <= WINDOW_BYTES;
        if (!canSend && !this.#short.size) return;
        const short = this.#short.size && (!canSend || this.#burst < SHORT_BURST);
        const queue = short ? this.#short : this.#bulk;
        const { handle, part, cost, resolve } = short ? queue.values().next().value : next;
        queue.delete(handle);
        this.#burst = short && next ? this.#burst + 1 : 0;
        const data = { id: handle.id, ...part };
        if (cost) {
          this.#sent += cost;
          data.upto = this.#sent;
          this.#watch();
        }
        try {
          await this.#send(data);
        } catch {
          handle.close();
        } finally {
          resolve();
        }
      }
    } finally {
      this.#sending = false;
    }
  }
}
