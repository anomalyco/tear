/** A Worker module whose top level fetches outside the system, and catches the failure. */
export const loaded = await fetch("http://127.0.0.1:1/top-level").then(
  () => "fetched",
  (err: Error) => `caught ${err.name}`,
);

export default {
  async fetch(): Promise<Response> {
    return new Response(loaded);
  },
};
