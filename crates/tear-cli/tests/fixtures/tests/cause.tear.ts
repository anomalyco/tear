/**
 * A host whose act fails the way an ORM over a Postgres driver fails: the driver's error carries
 * the SQLSTATE in `code`, and the ORM wraps it as `cause` under its own "Failed query" error.
 */

import { choice, host, test } from "@tear/mbt";

class DatabaseError extends Error {
  override name = "DatabaseError";
  constructor(message: string, readonly code: string) {
    super(message);
  }
}

class QueryError extends Error {
  override name = "QueryError";
}

type Act = { op: "Transfer" };

const db = host<object, Act, null, null>({
  open: () => ({}),
  act: () => {
    throw new QueryError("Failed query: update accounts set balance = $1", { cause: new DatabaseError("deadlock detected", "40P01") });
  },
  observe: () => null,
});

export default test<Act, Record<string, never>, { db: typeof db }>({
  id: "cause-ts",
  maxSteps: 1,
  hosts: { db },
  state: () => ({}),
  choices: () => [choice({ op: "Transfer" as const })],
  act(w, a) {
    w.hosts.db.send(a);
  },
});
