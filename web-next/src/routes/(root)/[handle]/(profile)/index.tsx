import type { Uuid } from "@hackerspub/models/uuid";
import { Link, Meta } from "@solidjs/meta";
import { type RouteDefinition, useParams } from "@solidjs/router";
import { decodeRouteParam } from "~/lib/routeParam.ts";
import { graphql } from "relay-runtime";
import { createEffect, createSignal, For, onMount, Show } from "solid-js";
import { isServer } from "solid-js/web";
import {
  createPreloadedQuery,
  loadQuery,
  useRelayEnvironment,
} from "solid-relay";
import { ActorPostList } from "~/components/ActorPostList.tsx";
import { NarrowContainer } from "~/components/NarrowContainer.tsx";
import { NavigateIfHandleIsNotCanonical } from "~/components/NavigateIfHandleIsNotCanonical.tsx";
import { NotFoundPage } from "~/components/NotFoundPage.tsx";
import { PostCard } from "~/components/PostCard.tsx";
import { PostListSkeleton } from "~/components/PostListSkeleton.tsx";
import { ProfileCard } from "~/components/ProfileCard.tsx";
import { ProfileTabs } from "~/components/ProfileTabs.tsx";
import { Title } from "~/components/Title.tsx";
import { useActingAccount } from "~/contexts/ActingAccountContext.tsx";
import { useLingui } from "~/lib/i18n/macro.ts";
import {
  PROFILE_PAGE_BASE_QUERY_KEY,
  PROFILE_PAGE_PINS_QUERY_KEY,
  PROFILE_PAGE_POSTS_BY_ID_QUERY_KEY,
  PROFILE_PAGE_POSTS_QUERY_KEY,
  profileContentRevalidating,
} from "~/lib/profileContentQueries.ts";
import IconPin from "~icons/lucide/pin";
import type { ProfilePageBaseQuery } from "~/__generated__/ProfilePageBaseQuery.graphql.ts";
import type { ProfilePageContentByIdQuery } from "~/__generated__/ProfilePageContentByIdQuery.graphql.ts";
import type { ProfilePageContentQuery } from "~/__generated__/ProfilePageContentQuery.graphql.ts";
import type { ProfilePagePinsQuery } from "~/__generated__/ProfilePagePinsQuery.graphql.ts";
import {
  createStablePreloadedQuery,
  routePreloadedQuery,
} from "~/lib/relayPreload.ts";

export const route = {
  matchFilters: {
    handle: /^@/,
  },
} satisfies RouteDefinition;

// Actor metadata and post content are split into two queries to keep each
// below the GraphQL complexity limit (20 000 unauthenticated / 25 000 authed).
// The former single ProfilePageQuery exceeded the limit at 24 572.
//
// Profile metadata (ProfileCard, ProfileTabs, nav redirect) is locale-independent
// and cheap, so it fetches under ProfilePageBaseQuery with no $locale argument.
// The paginated post list is locale-keyed and goes in ProfilePageContentQuery.
//
// Pins are loaded via a *separate* ProfilePagePinsQuery that fires client-side
// only (via createEffect, which is a no-op during SSR).  This prevents the
// pins + posts combined complexity from exceeding 20 000 for unauthenticated
// users: each of the two content queries is ~12 000 individually.
//
// We use two createPreloadedQuery calls rather than three because the original
// three-locale-keyed-query design caused a cascading reactive update / call-stack
// overflow during sidebar navigation (commit 22ea918e, XiNiHa/solid-relay#66).
// With only one locale-keyed query the dependency graph is asymmetric and the
// cascade does not occur.
//
// The remaining multi-second freeze on first navigation into this route is tracked
// upstream at https://github.com/XiNiHa/solid-relay/issues/66.
const ProfilePageBaseQuery = graphql`
  query ProfilePageBaseQuery($handle: String!, $actingAccountId: ID) {
    actorByHandle(handle: $handle, allowLocalHandle: true) {
      id
      uuid
      rawName
      username
      url
      iri
      local
      viewerBlocks(actingAccountId: $actingAccountId)
      blocksViewer(actingAccountId: $actingAccountId)
      ...NavigateIfHandleIsNotCanonical_actor
      ...ProfileCard_actor @arguments(actingAccountId: $actingAccountId)
      ...ProfileTabs_actor @arguments(actingAccountId: $actingAccountId)
    }
  }
`;

const ProfilePageContentQuery = graphql`
  query ProfilePageContentQuery(
    $handle: String!
    $locale: Locale
    $actingAccountId: ID
  ) {
    actorByHandle(handle: $handle, allowLocalHandle: true) {
      id
      isViewer(actingAccountId: $actingAccountId)
      viewerBlocks(actingAccountId: $actingAccountId)
      blocksViewer(actingAccountId: $actingAccountId)
      posts(first: 20, actingAccountId: $actingAccountId)
        @connection(key: "ActorPostList_posts") {
        __id
        edges {
          cursor
        }
      }
      ...ActorPostList_posts
        @arguments(locale: $locale, actingAccountId: $actingAccountId)
    }
  }
`;

const ProfilePageContentByIdQuery = graphql`
  query ProfilePageContentByIdQuery(
    $actorId: UUID!
    $locale: Locale
    $actingAccountId: ID
  ) {
    actorByUuid(uuid: $actorId) {
      id
      isViewer(actingAccountId: $actingAccountId)
      viewerBlocks(actingAccountId: $actingAccountId)
      blocksViewer(actingAccountId: $actingAccountId)
      posts(first: 20, actingAccountId: $actingAccountId)
        @connection(key: "ActorPostList_posts") {
        __id
        edges {
          cursor
        }
      }
      ...ActorPostList_posts
        @arguments(locale: $locale, actingAccountId: $actingAccountId)
    }
  }
`;

// Loaded client-side only (via createEffect) so that SSR never sends a query
// that would hit the complexity limit for unauthenticated users.  Complexity of
// pins(5) × PostCard is ~12 200, which is under 20 000 on its own.
const ProfilePagePinsQuery = graphql`
  query ProfilePagePinsQuery(
    $actorId: UUID!
    $locale: Locale
    $actingAccountId: ID
  ) {
    actorByUuid(uuid: $actorId) {
      id
      isViewer(actingAccountId: $actingAccountId)
      pins(first: 20) @connection(key: "ProfilePage_pins") {
        __id
        edges {
          node {
            ...PostCard_post
              @arguments(locale: $locale, actingAccountId: $actingAccountId)
            id
          }
          cursor
        }
        pageInfo {
          endCursor
          hasNextPage
        }
      }
    }
  }
`;

const loadBaseQuery = routePreloadedQuery(
  (handle: string, actingAccountId: string | null) =>
    loadQuery<ProfilePageBaseQuery>(
      useRelayEnvironment()(),
      ProfilePageBaseQuery,
      { handle, actingAccountId },
      { fetchPolicy: "store-and-network" },
    ),
  PROFILE_PAGE_BASE_QUERY_KEY,
);

const loadContentQuery = routePreloadedQuery(
  (handle: string, locale: string, actingAccountId: string | null) =>
    loadQuery<ProfilePageContentQuery>(
      useRelayEnvironment()(),
      ProfilePageContentQuery,
      { handle, locale, actingAccountId },
      { fetchPolicy: "store-and-network" },
    ),
  PROFILE_PAGE_POSTS_QUERY_KEY,
);

const loadContentByIdQuery = routePreloadedQuery(
  (actorId: Uuid, locale: string, actingAccountId: string | null) =>
    loadQuery<ProfilePageContentByIdQuery>(
      useRelayEnvironment()(),
      ProfilePageContentByIdQuery,
      { actorId, locale, actingAccountId },
      { fetchPolicy: "store-and-network" },
    ),
  PROFILE_PAGE_POSTS_BY_ID_QUERY_KEY,
);

const loadPinsQuery = routePreloadedQuery(
  (actorId: Uuid, locale: string, actingAccountId: string | null) =>
    loadQuery<ProfilePagePinsQuery>(
      useRelayEnvironment()(),
      ProfilePagePinsQuery,
      { actorId, locale, actingAccountId },
      { fetchPolicy: "store-and-network" },
    ),
  PROFILE_PAGE_PINS_QUERY_KEY,
);

export default function ProfilePage() {
  const { i18n, t } = useLingui();
  const actingAccount = useActingAccount();
  const params = useParams();
  const actingAccountId = () => actingAccount.selectedActingAccountId();
  const baseData = createStablePreloadedQuery<ProfilePageBaseQuery>(
    ProfilePageBaseQuery,
    () =>
      loadBaseQuery(
        decodeRouteParam(params.handle!),
        actingAccountId() ?? null,
      ),
  );
  const contentData = createStablePreloadedQuery<ProfilePageContentQuery>(
    ProfilePageContentQuery,
    () =>
      loadContentQuery(
        decodeRouteParam(params.handle!),
        i18n.locale,
        actingAccountId() ?? null,
      ),
  );

  // Both queries share the route's SSR Suspense boundary. Wait for them before
  // creating fragment readers: retrying after the content query resolves can
  // otherwise recreate ProfileCard with an empty fragment store. Read the
  // resources themselves to register pending work with Suspense. Client-side
  // loading stays independent, and pins remain deferred until after hydration.
  // eslint-disable-next-line solid/components-return-once -- SSR retries the component; the client never takes this branch.
  if (isServer && (baseData() == null || contentData() == null)) return null;

  // Pins are loaded client-side only, and must not render during the hydration
  // pass. If loadPinsQuery returns data synchronously (Relay store cache hit),
  // pinsData() would be truthy during the client's initial render while SSR
  // produced no pins HTML — causing a hydration mismatch.
  //
  // The hydrated guard ensures the createEffect body does not run until after
  // onMount fires (which is guaranteed post-hydration). createEffect then
  // tracks the header actor and i18n.locale reactively so pins reload on
  // subsequent navigations to other profiles.
  const [hydrated, setHydrated] = createSignal(false);
  onMount(() => setHydrated(true));

  // Keep both initial handle queries in parallel. During a handoff they can
  // resolve to different actors, so fetch posts for the header's actor by ID.
  const contentByIdData = createPreloadedQuery<ProfilePageContentByIdQuery>(
    ProfilePageContentByIdQuery,
    () => {
      if (!hydrated()) return null;
      const actor = baseData()?.actorByHandle;
      const content = contentData();
      if (
        actor == null ||
        content == null ||
        content.actorByHandle?.id === actor.id
      ) {
        return null;
      }
      return loadContentByIdQuery(
        actor.uuid,
        i18n.locale,
        actingAccountId() ?? null,
      );
    },
  );
  function getContentActor(
    actorId: string,
    initial: ProfilePageContentQuery["response"]["actorByHandle"],
  ) {
    if (initial?.id === actorId) return initial;
    const recovered = contentByIdData()?.actorByUuid;
    return recovered?.id === actorId ? recovered : null;
  }

  const [pinsQueryRef, setPinsQueryRef] = createSignal<ReturnType<
    typeof loadPinsQuery
  > | null>(null);
  createEffect(() => {
    if (!hydrated()) return;
    const actor = baseData()?.actorByHandle;
    if (actor == null) {
      setPinsQueryRef(null);
      return;
    }
    setPinsQueryRef(
      loadPinsQuery(actor.uuid, i18n.locale, actingAccountId() ?? null),
    );
  });
  const pinsData = createPreloadedQuery<ProfilePagePinsQuery>(
    ProfilePagePinsQuery,
    // pinsQueryRef() is null until the client effect fires; solid-relay's
    // createPreloadedQuery/createResource treats a null source as inactive.
    () => pinsQueryRef()!,
  );

  return (
    <Show keyed when={baseData()}>
      {(base) => (
        <>
          {/*
            `keyed` prevents a "Stale read from <Show>" race: when
            solid-relay's fragment subscription publishes a new snapshot
            inside `batch()`, a non-keyed `<Show>{(actor) => ...}` accessor
            can throw if `actorByHandle` flips to falsy in the same tick
            that an inner reactive computation re-runs. Reconcile keeps the
            actor's identity stable (`key: "__id"`), so `keyed` only
            re-mounts when navigating to a different actor.
          */}
          <Show
            keyed
            when={base.actorByHandle}
            fallback={<NotFoundPage fullscreen />}
          >
            {(actor) => (
              <NarrowContainer>
                <Link rel="canonical" href={actor.url ?? actor.iri} />
                <Link
                  rel="alternate"
                  type="application/activity+json"
                  href={actor.iri}
                />
                <Show when={actor.local}>
                  <Link
                    rel="alternate"
                    type="application/atom+xml"
                    href={`/@${actor.username}/feed.xml`}
                    title={actor.rawName ?? actor.username}
                  />
                  <Link
                    rel="alternate"
                    type="application/atom+xml"
                    href={`/@${actor.username}/feed.xml?articles`}
                    title={t`${actor.rawName ?? actor.username}'s articles`}
                  />
                </Show>
                <Title>{actor.rawName ?? actor.username}</Title>
                <Meta property="og:type" content="profile" />
                <Meta property="og:url" content={actor.url ?? actor.iri} />
                <Meta
                  property="og:title"
                  content={actor.rawName ?? actor.username}
                />
                <Show keyed when={profileOgImageUrl(actor)}>
                  {(ogImageUrl) => (
                    <>
                      <Meta property="og:image" content={ogImageUrl} />
                      <Meta property="og:image:width" content="1200" />
                      <Meta property="og:image:height" content="630" />
                      <Meta name="twitter:card" content="summary_large_image" />
                    </>
                  )}
                </Show>
                <Meta property="profile:username" content={actor.username} />
                <NavigateIfHandleIsNotCanonical $actor={actor} />
                <div>
                  <ProfileCard $actor={actor} />
                </div>
                <Show
                  keyed
                  when={contentData()}
                  fallback={<PostListSkeleton />}
                >
                  {(content) => (
                    <Show
                      keyed
                      when={getContentActor(actor.id, content.actorByHandle)}
                      fallback={<PostListSkeleton />}
                    >
                      {(contentActor) => {
                        const postConnections = () =>
                          contentActor.posts?.__id
                            ? [contentActor.posts.__id]
                            : [];
                        const viewerPostConnections = () =>
                          contentActor.isViewer ? postConnections() : [];
                        // Pin connections come from the client-only pinsData.
                        // Guard by actor.id to prevent showing stale pins from the
                        // previous profile during navigation while base has updated
                        // but the pins query response is still in flight.
                        const pinsActor = () => {
                          const pa = pinsData()?.actorByUuid;
                          return pa?.id === contentActor.id ? pa : null;
                        };
                        const pinConnections = () => {
                          const a = pinsActor();
                          return a?.pins.__id ? [a.pins.__id] : [];
                        };
                        const viewerPinConnections = () =>
                          contentActor.isViewer || pinsActor()?.isViewer
                            ? pinConnections()
                            : [];
                        return (
                          <Show
                            when={
                              !contentActor.viewerBlocks &&
                              !contentActor.blocksViewer &&
                              !profileContentRevalidating()
                            }
                          >
                            <div class="p-4">
                              <ProfileTabs selected="posts" $actor={actor} />
                              <Show keyed when={pinsActor()}>
                                {(pa) => (
                                  <Show
                                    when={(pa.pins?.edges?.length ?? 0) > 0}
                                  >
                                    <section class="my-4">
                                      <h2 class="mb-2 flex items-center gap-2 px-1 text-sm font-medium text-muted-foreground">
                                        <IconPin class="size-4" />
                                        {t`Pinned posts`}
                                      </h2>
                                      <div class="overflow-hidden rounded-lg border bg-card shadow-sm">
                                        <For each={pa.pins?.edges ?? []}>
                                          {(edge) => (
                                            <PostCard
                                              $post={edge.node}
                                              connections={viewerPostConnections()}
                                              pinConnections={viewerPinConnections()}
                                            />
                                          )}
                                        </For>
                                      </div>
                                    </section>
                                  </Show>
                                )}
                              </Show>
                              <ActorPostList
                                $posts={contentActor}
                                pinConnections={viewerPinConnections()}
                              />
                            </div>
                          </Show>
                        );
                      }}
                    </Show>
                  )}
                </Show>
              </NarrowContainer>
            )}
          </Show>
        </>
      )}
    </Show>
  );
}

function profileOgImageUrl(actor: {
  readonly local: boolean;
  readonly url: string | null | undefined;
}) {
  if (!actor.local || actor.url == null) return undefined;
  const url = new URL(actor.url);
  url.pathname = `${url.pathname.replace(/\/$/, "")}/og`;
  return url.toString();
}
