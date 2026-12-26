import "server-only";

import { createHash } from "node:crypto";
import { setMaxListeners } from "node:events";
import { Client } from "pg";
import type { Prisma } from "@/generated/prisma/client";
import { usesSqlite } from "@/lib/database";

type Topic = { tenantId: string; feature: string; resourceId: string };
const topicId = ({ tenantId, feature, resourceId }: Topic) =>
  createHash("sha256").update(JSON.stringify([tenantId, feature, resourceId])).digest("hex");

// PostgreSQL delivers this only after commit. The journal remains authoritative.
export async function publishChange(tx: Prisma.TransactionClient, topic: Topic) {
  if (!usesSqlite()) await tx.$queryRaw`SELECT pg_notify('studio_change', ${topicId(topic)})::text`;
}

// Share a single LISTEN connection across all active HTTP streams in this process.
// No tenant data or replay state is kept on the notification connection.
export class ChangeFeed {
  private connection?: Promise<Client>;
  private readonly signals = new EventTarget();
  private active = 0;
  private current?: Client;

  constructor(private readonly connectionString?: string) {
    setMaxListeners(0, this.signals);
  }

  private async connect() {
    const client = new Client({ connectionString: this.connectionString ?? process.env.DATABASE_URL, connectionTimeoutMillis: 3000 });
    this.current = client;
    const disconnected = () => {
      if (this.current !== client) return;
      this.current = undefined;
      this.connection = undefined;
      this.signals.dispatchEvent(new Event("disconnected"));
    };
    client.on("notification", message => {
      if (message.channel === "studio_change" && message.payload && /^[0-9a-f]{64}$/.test(message.payload)) {
        this.signals.dispatchEvent(new Event(message.payload));
      }
    });
    client.once("error", disconnected);
    client.once("end", disconnected);
    try {
      await client.connect();
      await client.query("LISTEN studio_change");
      return client;
    } catch (cause) {
      disconnected();
      await client.end();
      throw cause;
    }
  }

  async open(topic: Topic, signal: AbortSignal) {
    const name = topicId(topic);
    const postgres = !usesSqlite();
    if (postgres) await (this.connection ??= this.connect());
    this.active++;
    let pending = false;
    let closed = false;
    let resume: (() => void) | undefined;
    const wake = () => {
      pending = true;
      resume?.();
    };
    const close = () => {
      if (closed) return;
      closed = true;
      resume?.();
      signal.removeEventListener("abort", close);
      this.signals.removeEventListener(name, wake);
      this.signals.removeEventListener("disconnected", close);
      if (--this.active === 0 && this.connection) {
        const old = this.connection;
        this.connection = undefined;
        this.current = undefined;
        void old.then(client => client.end()).catch(() => console.warn("Studio notification disconnect failed."));
      }
    };
    this.signals.addEventListener(name, wake);
    this.signals.addEventListener("disconnected", close);
    signal.addEventListener("abort", close, { once: true });
    if (signal.aborted) close();
    return {
      close,
      async wait() {
        if (!pending && !closed) {
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 2000);
            resume = () => { clearTimeout(timer); resolve(); };
          });
          resume = undefined;
        }
        pending = false;
        return !closed;
      },
    };
  }
}

export const studioFeed = new ChangeFeed();
