/**
 * Production wiring, for reference: the same layers with the real platform. tear's hosts
 * (`../hosts/*.ts`) replace exactly these provides and nothing else. (Not run in tests: it needs
 * `@effect/platform-bun`, which the spike doesn't install.)
 *
 * ```ts
 * ServerLive.pipe(
 *   Layer.provide(BunHttpServer.layer({ port: 4096 })),
 *   Layer.provide(FetchHttpClient.layer),
 *   Layer.launch,
 *   BunRuntime.runMain,
 * )
 * ```
 */
export {};
