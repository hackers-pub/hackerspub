import assert from "node:assert/strict";
import test from "node:test";
import { eq } from "drizzle-orm";
import { countUnreadNotifications } from "./notification.ts";
import {
  accountTable,
  actorTable,
  invitationDistributionTable,
  notificationTable,
} from "./schema.ts";
import { generateUuidV7 } from "./uuid.ts";
import {
  insertAccountWithActor,
  insertRemoteActor,
  withRollback,
} from "../test/postgres.ts";

test("countUnreadNotifications respects the read boundary and filters notifications without actors except invitations", async () => {
  await withRollback(async (tx) => {
    const { account, actor } = await insertAccountWithActor(tx, {
      username: "unreadcount",
      name: "Unread Count",
      email: "unreadcount@example.com",
    });
    const remote = await insertRemoteActor(tx, {
      username: "unreadsender",
      name: "Unread Sender",
      host: "remote.example",
    });
    const accountId = account.id;
    const boundary = new Date("2026-04-15T00:00:00Z");
    const newer = new Date(boundary.getTime() + 1);
    const invitationDistributionId = generateUuidV7();
    await tx.insert(invitationDistributionTable).values({
      id: invitationDistributionId,
      kind: "manual",
      amount: 1,
      accountsAffected: 1,
      eligibleAccountsCount: 1,
      topThirdCount: 0,
      cutoffDate: boundary,
      periodEnd: boundary,
    });
    await tx.insert(notificationTable).values([
      {
        id: generateUuidV7(),
        accountId,
        type: "follow",
        actorIds: [actor.id],
        created: boundary,
      },
      {
        id: generateUuidV7(),
        accountId,
        type: "follow",
        actorIds: [remote.id],
        created: newer,
      },
      {
        id: generateUuidV7(),
        accountId,
        type: "follow",
        actorIds: [remote.id, actor.id],
        created: newer,
      },
      {
        id: generateUuidV7(),
        accountId,
        type: "follow",
        actorIds: [],
        created: newer,
      },
      {
        id: generateUuidV7(),
        accountId,
        type: "invitation_granted",
        invitationDistributionId,
        invitationAmount: 1,
        actorIds: [],
        created: newer,
      },
    ]);

    assert.equal(await countUnreadNotifications(tx, accountId), 4);
    await tx
      .update(accountTable)
      .set({ notificationRead: boundary })
      .where(eq(accountTable.id, accountId));
    assert.equal(await countUnreadNotifications(tx, accountId), 3);
    await tx.delete(actorTable).where(eq(actorTable.id, remote.id));
    assert.equal(await countUnreadNotifications(tx, accountId), 2);
    assert.equal(await countUnreadNotifications(tx, generateUuidV7()), 0);
  });
});
