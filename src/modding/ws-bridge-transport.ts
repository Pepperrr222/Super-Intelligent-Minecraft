import { isBridgeWrite, type BridgeRequest, type ModBridgeTransport } from './bridge-protocol.js';

type Pending = {
  send(): void;
  finish(result: unknown): void;
  fail(reason: unknown): void;
};

/** One connection per session. Never replay a write after a link failure. */
export class WebSocketModBridgeTransport implements ModBridgeTransport {
  private readonly socket: WebSocket;
  private readonly pending = new Map<BridgeRequest['id'], Pending>();
  private closed?: Error;

  constructor(url: string) {
    if (!/^wss?:\/\//i.test(url)) throw new TypeError('Expected ws:// or wss:// bridge URL');
    const socket = this.socket = new WebSocket(url);
    socket.addEventListener('open', () => {
      for (const request of this.pending.values()) request.send();
    });
    socket.addEventListener('message', ({ data }) => {
      try {
        const reply = JSON.parse(data);
        if (typeof reply?.id !== 'string' && !Number.isSafeInteger(reply?.id)) throw Error();
        // A response can arrive after its request was cancelled.
        this.pending.get(reply.id)?.finish(reply);
      } catch {
        this.disconnect(new Error('Invalid bridge JSON-RPC response'));
      }
    });
    socket.addEventListener('error', () => this.disconnect(new Error('Bridge WebSocket error')));
    socket.addEventListener('close', event => this.disconnect(new Error('Bridge disconnected: ' + event.code)));
  }

  request(message: BridgeRequest, signal: AbortSignal, beforeSend = signal): Promise<unknown> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      beforeSend.throwIfAborted();
      if (this.closed) throw this.closed;
      if (this.pending.has(message.id)) throw new Error('Duplicate bridge request ID');
      const clear = () => {
        beforeSend.removeEventListener('abort', abort);
        this.pending.delete(message.id);
      };
      const fail = (reason: unknown) => { clear(); reject(reason); };
      const abort = () => fail(beforeSend.reason);
      const send = () => {
        try {
          beforeSend.throwIfAborted();
          if (this.socket.readyState !== WebSocket.OPEN) throw new Error('Bridge disconnected');
          this.socket.send(JSON.stringify(message));
          // Once sent, keep routing this ID until a reply or disconnect. The
          // client can stop waiting without changing the fate of a server write.
          if (isBridgeWrite(message.method)) beforeSend.removeEventListener('abort', abort);
        } catch (error) { fail(error); }
      };
      beforeSend.addEventListener('abort', abort, { once: true });
      this.pending.set(message.id, { send, finish: result => { clear(); resolve(result); }, fail });
      if (this.socket.readyState !== WebSocket.CONNECTING) send();
    });
  }

  private disconnect(error: Error) {
    if (this.closed) return;
    this.closed = error;
    for (const request of this.pending.values()) request.fail(error);
    if (this.socket.readyState < WebSocket.CLOSING) this.socket.close();
  }

  close() { this.disconnect(new Error('Bridge closed')); }
}
