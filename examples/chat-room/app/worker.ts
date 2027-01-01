/**
 * A chat room with a limited number of members: one `Room` Durable Object per room, called by its
 * methods, and `env` imported rather than passed around. There are no tear imports.
 */
import { DurableObject, env } from "cloudflare:workers";

export class Room extends DurableObject {
  async join(name: string): Promise<"joined" | "full" | "unknown"> {
    if (await this.isFull()) return "full";

    const profile = await fetch(`${env.PROFILES_URL}/${name}`);
    if (!profile.ok) return "unknown";

    // The object takes other calls while it waits for a fetch, so the last place may be gone.
    if (env.PLANTED_BUG !== "check-before-fetch" && (await this.isFull())) return "full";

    await this.ctx.storage.put(`member:${name}`, true);
    return "joined";
  }

  private async isFull(): Promise<boolean> {
    return (await this.ctx.storage.list({ prefix: "member:" })).size >= env.MAX_MEMBERS;
  }
}

export default {
  async fetch(request) {
    const [, room, name] = new URL(request.url).pathname.split("/");
    if (!room || !name) return new Response("expected /<room>/<name>", { status: 404 });
    return new Response(await env.ROOM.getByName(room).join(name));
  },
} satisfies ExportedHandler;
