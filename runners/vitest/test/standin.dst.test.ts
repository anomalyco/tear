import { expect, test } from "vitest";
import { dst } from "@tear/host/dst";

test("nextRequest() returns requests in arrival order when a later body finishes first", async () => {
  const api = await dst.standin("api");
  const send = (path: string, body: string) => fetch(api.url + path, { method: "POST", body }).then((res) => res.text());
  const photo = send("/photo", "x".repeat(4 * 1024 * 1024));
  const caption = send("/caption", "hi");
  (await api.nextRequest()).reply({ body: "photo" });
  (await api.nextRequest()).reply({ body: "caption" });
  expect(await Promise.all([photo, caption])).toEqual(["photo", "caption"]);
});
