import type { InboxContext } from "@fedify/fedify";
import {
  type Add,
  type Announce,
  type Create,
  type Delete,
  EmojiReact,
  Like,
  Note,
  type Remove,
  Tombstone,
  type Undo,
  type Update,
} from "@fedify/vocab";
import { getLogger } from "@logtape/logtape";
import { and, eq, or } from "drizzle-orm";
import {
  getPersistedActor,
  isCachedActorFederationBlocked,
  isFederationBlocked,
  persistActor,
} from "@hackerspub/models/actor";
import type { ContextData } from "@hackerspub/models/context";
import { refreshNewsScoresForPostId } from "@hackerspub/models/news";
import {
  createMentionNotification,
  createQuoteNotification,
  createReplyNotification,
  createShareNotification,
  deleteShareNotification,
} from "@hackerspub/models/notification";
import { isPostObject, type PostObject } from "@hackerspub/models/post/core";
import { updateRepliesCount } from "@hackerspub/models/post/engagement";
import {
  deletePersistedPost,
  deleteSharedPost,
  PERSIST_POST_OVERALL_BUDGET_MS,
  persistPost,
  persistSharedPost,
  REMOTE_FETCH_TIMEOUT_MS,
  withDocumentLoaderTimeout,
} from "@hackerspub/models/post/remote";
import { persistPollVoteResult } from "@hackerspub/models/poll";
import {
  deleteReaction,
  persistReaction,
  updateReactionsCounts,
} from "@hackerspub/models/reaction";
import { pinTable, type Post, reactionTable } from "@hackerspub/models/schema";
import {
  addPostToTimeline,
  addTagsPubPostToTimeline,
  removeFromTimeline,
} from "@hackerspub/models/timeline";
import { toApplicationContext } from "../context.ts";
import { isTagsPubHashtagActor } from "../tags-pub.ts";

const logger = getLogger(["hackerspub", "federation", "inbox", "subscribe"]);

export async function onPostCreated(
  fedCtx: InboxContext<ContextData>,
  create: Create,
): Promise<void> {
  logger.debug("On post created: {create}", { create });
  if (create.objectId?.origin !== create.actorId?.origin) return;
  // Check the cached actor before dereferencing the object, so a
  // federation-blocked actor cannot make us spend remote fetches.
  if (await isCachedActorFederationBlocked(fedCtx.data.db, create.actorId)) {
    return;
  }
  const object = await create.getObject({ ...fedCtx, suppressError: true });
  if (!isPostObject(object)) return;
  if (object.attributionId?.href !== create.actorId?.href) return;
  const vote = await checkInboxPollVote(fedCtx, object);
  if (vote.attempted) return;
  const { db } = fedCtx.data;
  const post = await persistPost(toApplicationContext(fedCtx), object, {
    replies: true,
    allowUnresolvedDirectReply: true,
    replyTargetLookup: vote.replyTargetLookup,
    documentLoader: fedCtx.documentLoader,
    contextLoader: fedCtx.contextLoader,
  });
  if (post != null) {
    await addPostToTimeline(db, post);
    if (post.replyTarget != null) {
      await updateRepliesCount(db, post.replyTarget, 1);
    }
    // A direct reply can name a parent outside its own audience.
    const canNotify = (actorId: typeof post.actorId) =>
      post.visibility !== "direct" ||
      post.replyTargetIri == null ||
      post.mentions.some((mention) => mention.actorId === actorId);
    if (
      post.replyTarget?.actor.accountId != null &&
      canNotify(post.replyTarget.actorId)
    ) {
      await createReplyNotification(
        db,
        post.replyTarget.actor.accountId,
        post,
        post.actor,
      );
    }
    if (
      post.quotedPost?.actor.accountId != null &&
      canNotify(post.quotedPost.actorId)
    ) {
      await createQuoteNotification(
        db,
        post.quotedPost.actor.accountId,
        post,
        post.actor,
      );
    }
    for (const mention of post.mentions) {
      if (mention.actor.accountId == null) continue;
      if (post.replyTarget?.actorId === mention.actorId) continue;
      if (post.quotedPost?.actorId === mention.actorId) continue;
      await createMentionNotification(
        db,
        mention.actor.accountId,
        post,
        post.actor,
      );
    }
  }
}

export async function onPostUpdated(
  fedCtx: InboxContext<ContextData>,
  update: Update,
  object?: unknown,
): Promise<void> {
  logger.debug("On post updated: {update}", { update });
  if (update.objectId?.origin !== update.actorId?.origin) return;
  const postObject =
    object ?? (await update.getObject({ ...fedCtx, suppressError: true }));
  if (!isPostObject(postObject)) return;
  if (postObject.attributionId?.href !== update.actorId?.href) return;
  await persistPost(toApplicationContext(fedCtx), postObject, {
    replies: true,
    allowUnresolvedDirectReply: true,
    documentLoader: fedCtx.documentLoader,
    contextLoader: fedCtx.contextLoader,
  });
}

async function checkInboxPollVote(
  fedCtx: InboxContext<ContextData>,
  post: PostObject,
): Promise<{
  attempted: boolean;
  replyTargetLookup?: { declared: URL; unavailable: boolean };
}> {
  const declared = post.replyTargetId;
  if (!(post instanceof Note) || declared == null) return { attempted: false };
  const vote = await persistPollVoteResult(toApplicationContext(fedCtx), post, {
    allowUnresolvedDirectReply: true,
    documentLoader: fedCtx.documentLoader,
    contextLoader: fedCtx.contextLoader,
  });
  return {
    attempted: vote.attempted,
    replyTargetLookup: {
      declared,
      unavailable: vote.unavailableReplyTarget ?? false,
    },
  };
}

export async function onPostDeleted(
  fedCtx: InboxContext<ContextData>,
  del: Delete,
  resolved?: Readonly<{ object: unknown }>,
): Promise<boolean> {
  logger.debug("On post deleted: {delete}", { delete: del });
  if (del.objectId?.origin !== del.actorId?.origin) return false;
  const object =
    resolved == null
      ? await del.getObject({ ...fedCtx, suppressError: true })
      : resolved.object;
  if (
    !(isPostObject(object) || object instanceof Tombstone) ||
    object.id == null ||
    del.actorId == null
  ) {
    return false;
  }
  return await deletePersistedPost(fedCtx.data.db, object.id, del.actorId);
}

export async function onPostShared(
  fedCtx: InboxContext<ContextData>,
  announce: Announce,
): Promise<void> {
  logger.debug("On post shared: {announce}", { announce });
  const actorId = announce.actorId;
  if (
    announce.id == null ||
    actorId == null ||
    announce.id.origin !== actorId.origin
  ) {
    return;
  }
  // One shared budget for the entire handler: the pre-check getObject() below,
  // plus all of persistSharedPost (getActor, getObject, persistPost subtree),
  // plus the post-persist DB writes all count against the same 90s deadline so
  // their aggregate cannot reach the 180s MQ handlerTimeout (GRAPHQL-1H).
  if (await isCachedActorFederationBlocked(fedCtx.data.db, actorId)) {
    return;
  }
  const overallSignal = AbortSignal.timeout(PERSIST_POST_OVERALL_BUDGET_MS);
  const boundedLoader = withDocumentLoaderTimeout(
    fedCtx.documentLoader,
    REMOTE_FETCH_TIMEOUT_MS,
    overallSignal,
  );
  const object = await announce.getObject({
    ...fedCtx,
    documentLoader: boundedLoader,
    suppressError: true,
  });
  if (!isPostObject(object)) return;
  if (isTagsPubHashtagActor(actorId.href)) {
    const post = await persistPost(toApplicationContext(fedCtx), object, {
      replies: true,
      documentLoader: boundedLoader,
      contextLoader: fedCtx.contextLoader,
      signal: overallSignal,
    });
    if (post != null) {
      await addTagsPubPostToTimeline(fedCtx.data.db, post);
    }
    return;
  }
  const post = await persistSharedPost(toApplicationContext(fedCtx), announce, {
    ...fedCtx,
    documentLoader: boundedLoader,
    signal: overallSignal,
  });
  if (post != null) {
    const { db } = fedCtx.data;
    await addPostToTimeline(db, post);
    if (post.sharedPost.actor.accountId != null) {
      await createShareNotification(
        db,
        post.sharedPost.actor.accountId,
        post.sharedPost,
        post.actor,
        post.published,
      );
    }
    // When tags.pub announces a post, fan out the original to our local
    // hashtag followers — the share wrapper itself has no audience here.
    if (isTagsPubHashtagActor(post.actor.iri)) {
      await addTagsPubPostToTimeline(db, post.sharedPost);
    }
  }
}

export async function onPostUnshared(
  fedCtx: InboxContext<ContextData>,
  undo: Undo,
): Promise<boolean> {
  logger.debug("On post unshared: {undo}", { undo });
  if (undo.objectId == null || undo.actorId == null) return false;
  if (undo.objectId?.origin !== undo.actorId?.origin) return false;
  const { db } = fedCtx.data;
  const post = await deleteSharedPost(db, undo.objectId, undo.actorId);
  if (post == null) return false;
  await removeFromTimeline(db, post);
  if (post.sharedPostId != null) {
    const sharedPost = await db.query.postTable.findFirst({
      where: { id: post.sharedPostId },
      with: { actor: true },
    });
    if (sharedPost?.actor.accountId != null) {
      await deleteShareNotification(
        db,
        sharedPost.actor.accountId,
        sharedPost,
        post.actor,
      );
    }
  }
  return true;
}

export async function onReactedOnPost(
  fedCtx: InboxContext<ContextData>,
  reaction: Like | EmojiReact,
): Promise<void> {
  logger.debug("On post reacted: {reaction}", { reaction });
  const reactionObject = await persistReaction(
    toApplicationContext(fedCtx),
    reaction,
    fedCtx,
  );
  if (reactionObject == null) return;
  await updateReactionsCounts(fedCtx.data.db, reactionObject.postId);
}

export async function onReactionUndoneOnPost(
  fedCtx: InboxContext<ContextData>,
  undo: Undo,
): Promise<boolean> {
  logger.debug("On reaction undone: {undo}", { undo });
  if (undo.objectId == null || undo.actorId == null) return false;
  if (undo.objectId?.origin !== undo.actorId?.origin) return false;
  const object = await undo.getObject({ ...fedCtx, suppressError: true });
  const { db } = fedCtx.data;
  if (object == null) {
    const rows = await db
      .delete(reactionTable)
      .where(eq(reactionTable.iri, undo.objectId.href))
      .returning();
    if (rows.length < 1) return false;
    await updateReactionsCounts(db, rows[0].postId);
    // A removed remote reaction leaves no recent source row for the sweep, so
    // re-score the reacted post's link (if any) here.
    await refreshNewsScoresForPostId(db, rows[0].postId);
    return true;
  } else if (object instanceof Like || object instanceof EmojiReact) {
    const reaction = await deleteReaction(db, object, fedCtx);
    if (reaction == null) return false;
    await updateReactionsCounts(db, reaction.postId);
    await refreshNewsScoresForPostId(db, reaction.postId);
    return true;
  }
  return false;
}

export async function onPostPinned(
  fedCtx: InboxContext<ContextData>,
  add: Add,
): Promise<void> {
  logger.debug("On post pinned: {add}", { add });
  if (add.actorId == null || add.targetId == null || add.objectId == null) {
    return;
  }
  if (isTagsPubHashtagActor(add.actorId.href)) return;
  let actor = await getPersistedActor(fedCtx.data.db, add.actorId);
  if (actor != null && isFederationBlocked(actor)) return;
  if (actor?.featuredUrl == null) {
    const actorObject = await add.getActor({ ...fedCtx, suppressError: true });
    if (actorObject == null) return;
    actor = await persistActor(
      toApplicationContext(fedCtx),
      actorObject,
      fedCtx,
    );
    if (actor?.featuredUrl == null) return;
  }
  if (add.targetIds.find((tid) => tid.href === actor.featuredUrl) == null) {
    return;
  }
  const pinnedPosts: Post[] = [];
  for await (const obj of add.getObjects({ ...fedCtx, suppressError: true })) {
    if (!isPostObject(obj)) continue;
    const post = await persistPost(toApplicationContext(fedCtx), obj, fedCtx);
    if (post != null) pinnedPosts.push(post);
  }
  if (pinnedPosts.length > 0) {
    await fedCtx.data.db
      .insert(pinTable)
      .values(
        pinnedPosts.map((post) => ({
          postId: post.id,
          actorId: actor.id,
        })),
      )
      .onConflictDoNothing();
  }
}

export async function onPostUnpinned(
  fedCtx: InboxContext<ContextData>,
  remove: Remove,
): Promise<void> {
  logger.debug("On post unpinned: {remove}", { remove });
  if (
    remove.actorId == null ||
    remove.targetId == null ||
    remove.objectId == null
  ) {
    return;
  }
  if (isTagsPubHashtagActor(remove.actorId.href)) return;
  let actor = await getPersistedActor(fedCtx.data.db, remove.actorId);
  if (actor?.featuredUrl == null) {
    const actorObject = await remove.getActor({
      ...fedCtx,
      suppressError: true,
    });
    if (actorObject == null) return;
    actor = await persistActor(
      toApplicationContext(fedCtx),
      actorObject,
      fedCtx,
    );
    if (actor?.featuredUrl == null) return;
  }
  if (remove.targetIds.find((tid) => tid.href === actor.featuredUrl) == null) {
    return;
  }
  const unpinnedPosts: Post[] = [];
  for await (const obj of remove.getObjects({
    ...fedCtx,
    suppressError: true,
  })) {
    if (!isPostObject(obj)) continue;
    const post = await persistPost(toApplicationContext(fedCtx), obj, fedCtx);
    if (post != null) unpinnedPosts.push(post);
  }
  if (unpinnedPosts.length > 0) {
    await fedCtx.data.db
      .delete(pinTable)
      .where(
        or(
          ...unpinnedPosts.map((post) =>
            and(eq(pinTable.postId, post.id), eq(pinTable.actorId, actor.id)),
          ),
        ),
      );
  }
}
