import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { integer, pgTable, varchar } from "drizzle-orm/pg-core";
import type { PoolClient } from "pg";

export const accounts = pgTable("accounts", {
  id: varchar("id", { length: 16 }).primaryKey(),
  balance: integer("balance").notNull(),
});

export type Withdrawal = { ok: true } | { ok: false; balance: number };

export interface Bank {
  withdraw(account: string, amount: number): Promise<Withdrawal>;
}

export function bank(connection: PoolClient, opts: { lockRows: boolean }): Bank {
  const database = drizzle(connection);
  return {
    async withdraw(account, amount) {
      return database.transaction(async (transaction) => {
        const read = transaction.select().from(accounts).where(eq(accounts.id, account));
        const rows = opts.lockRows ? await read.for("update") : await read;
        const row = rows[0];
        if (row === undefined) throw new Error(`bank: no account ${account}`);
        if (row.balance < amount) return { ok: false, balance: row.balance };
        await transaction
          .update(accounts)
          .set({ balance: sql`${accounts.balance} - ${amount}` })
          .where(eq(accounts.id, account));
        return { ok: true };
      });
    },
  };
}
