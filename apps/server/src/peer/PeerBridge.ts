// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node TLS accepts a NodeStream.Duplex as its underlying transport.
import * as NodeStream from "node:stream";
import {
  PeerBridgeOp as Op,
  peerBridgeFrame,
  readPeerBridgeFrame,
  isPeerBridgeUrl,
} from "@t3tools/contracts/peerLink";
import * as Context from "effect/Context";

export const Bridge = Context.Reference<ReturnType<typeof make> | undefined>("t3/peer/Bridge", {
  defaultValue: () => undefined,
});

const maxChannels = 128;
const maxBuffered = 8 * 1024 * 1024;

export const make = () => {
  type Client = { routes: Set<string>; open: (url: string) => NodeStream.Duplex | undefined };
  const clients = new Set<Client>();
  let accept: ((stream: NodeStream.Duplex) => void) | undefined;

  const join = (send: (data: Uint8Array) => void) => {
    const streams = new Map<number, NodeStream.Duplex>();
    let sequence = 1;
    const streamFor = (channel: number) => {
      const stream = new NodeStream.Duplex({
        allowHalfOpen: false,
        read() {},
        write(chunk: Buffer, _encoding, done) {
          send(peerBridgeFrame(Op.data, channel, chunk));
          done();
        },
        destroy(error, done) {
          if (streams.delete(channel)) send(peerBridgeFrame(Op.close, channel));
          done(error);
        },
      });
      stream.on("error", () => stream.destroy());
      streams.set(channel, stream);
      return stream;
    };
    const client: Client = {
      routes: new Set(),
      open(url) {
        if (!client.routes.has(url) || streams.size >= maxChannels) return;
        const id = sequence;
        sequence = (sequence + 2) >>> 0;
        const stream = streamFor(id);
        send(peerBridgeFrame(Op.open, id, url));
        return stream;
      },
    };
    clients.add(client);
    return {
      receive(data: Uint8Array) {
        const frame = readPeerBridgeFrame(data);
        if (!frame) return;
        const { op, channel, payload } = frame;
        if (channel === 0) {
          if (op === Op.routes && payload.length <= 65536) {
            client.routes = new Set(
              new TextDecoder().decode(payload).split("\n").filter(isPeerBridgeUrl),
            );
          }
          return;
        }
        const stream = streams.get(channel);
        if (op === Op.open && channel % 2 === 0 && !stream) {
          if (accept && streams.size < maxChannels) accept(streamFor(channel));
          else send(peerBridgeFrame(Op.close, channel));
        } else if (stream && op === Op.data) {
          if (stream.readableLength + payload.length > maxBuffered) stream.destroy();
          else stream.push(payload);
        } else if (stream && op === Op.close) {
          streams.delete(channel);
          stream.push(null);
        }
      },
      close() {
        clients.delete(client);
        const active = [...streams.values()];
        streams.clear();
        for (const stream of active) stream.destroy();
      },
    };
  };
  return {
    listen: (handler: (socket: NodeStream.Duplex) => void) => {
      accept = handler;
    },
    join,
    open(url: string) {
      for (const client of clients) {
        const stream = client.open(url);
        if (stream) return stream;
      }
      return undefined;
    },
  };
};
