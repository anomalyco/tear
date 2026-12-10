/** A Worker module whose top level awaits a fetch outside the system. */
export const loaded = await fetch("http://127.0.0.1:1/top-level");

export default {
  async fetch(): Promise<Response> {
    return new Response(String(loaded.status));
  },
};
