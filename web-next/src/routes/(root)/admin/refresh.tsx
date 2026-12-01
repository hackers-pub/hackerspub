import { Navigate, useNavigate } from "@solidjs/router";
import { fetchQuery, graphql, type Subscription } from "relay-runtime";
import { createSignal, onCleanup, Show } from "solid-js";
import { createMutation, loadQuery, useRelayEnvironment } from "solid-relay";
import { AdminTabs } from "~/components/AdminTabs.tsx";
import { NarrowContainer } from "~/components/NarrowContainer.tsx";
import { Title } from "~/components/Title.tsx";
import { Button } from "~/components/ui/button.tsx";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "~/components/ui/card.tsx";
import {
  Combobox,
  ComboboxContent,
  ComboboxControl,
  ComboboxInput,
  ComboboxItem,
  ComboboxItemIndicator,
  ComboboxItemLabel,
  ComboboxTrigger,
} from "~/components/ui/combobox.tsx";
import {
  TextField,
  TextFieldInput,
  TextFieldLabel,
} from "~/components/ui/text-field.tsx";
import { showToast } from "~/components/ui/toast.tsx";
import { useLingui } from "~/lib/i18n/macro.ts";
import {
  createStablePreloadedQuery,
  routePreloadedQuery,
} from "~/lib/relayPreload.ts";
import type { refreshAccountSearchQuery } from "~/__generated__/refreshAccountSearchQuery.graphql.ts";
import type { refreshPageMutation } from "~/__generated__/refreshPageMutation.graphql.ts";
import type { refreshPageQuery } from "~/__generated__/refreshPageQuery.graphql.ts";

const refreshPageQuery = graphql`
  query refreshPageQuery {
    viewer {
      moderator
    }
  }
`;

const loadAdminRefreshPageQuery = routePreloadedQuery(
  () =>
    loadQuery<refreshPageQuery>(
      useRelayEnvironment()(),
      refreshPageQuery,
      {},
      { fetchPolicy: "network-only" },
    ),
  "loadAdminRefreshPageQuery",
);

const refreshAccountSearchQuery = graphql`
  query refreshAccountSearchQuery($search: String!) {
    adminAccounts(first: 20, search: $search) {
      edges {
        node {
          id
          username
          name
        }
      }
    }
  }
`;

type SigningAccount = NonNullable<
  refreshAccountSearchQuery["response"]["adminAccounts"]
>["edges"][number]["node"];

function accountLabel(account: SigningAccount): string {
  return account.name.length > 0
    ? `${account.name} · @${account.username}`
    : `@${account.username}`;
}

interface SigningAccountSelectProps {
  value: SigningAccount | null;
  onChange(value: SigningAccount | null): void;
  disabled: boolean;
}

function SigningAccountSelect(props: SigningAccountSelectProps) {
  const { t } = useLingui();
  const environment = useRelayEnvironment();
  const [accounts, setAccounts] = createSignal<readonly SigningAccount[]>([]);
  const [state, setState] = createSignal<
    "idle" | "loading" | "empty" | "error"
  >("idle");
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let subscription: Subscription | undefined;

  function resetSearch() {
    clearTimeout(timeout);
    subscription?.unsubscribe();
    setAccounts([]);
    setState("idle");
  }

  function searchAccounts(value: string) {
    resetSearch();
    const search = value.trim().replace(/^@/, "");
    if (search.length === 0) return;
    setState("loading");
    timeout = setTimeout(() => {
      subscription = fetchQuery<refreshAccountSearchQuery>(
        environment(),
        refreshAccountSearchQuery,
        { search },
      ).subscribe({
        next(data) {
          if (data.adminAccounts == null) {
            setState("error");
            return;
          }
          const results = data.adminAccounts.edges.map(({ node }) => node);
          setAccounts(results);
          setState(results.length === 0 ? "empty" : "idle");
        },
        error() {
          setState("error");
        },
      });
    }, 250);
  }

  onCleanup(resetSearch);
  const options = () => {
    const selected = props.value;
    const results = accounts();
    return selected == null ||
      results.some((account) => account.id === selected.id)
      ? [...results]
      : [selected, ...results];
  };
  return (
    <Combobox<SigningAccount>
      class="grid flex-1 gap-1.5"
      options={options()}
      optionValue="id"
      optionLabel={accountLabel}
      optionTextValue={accountLabel}
      value={props.value}
      onChange={props.onChange}
      onOpenChange={(open) => {
        if (!open) resetSearch();
      }}
      defaultFilter={(account, input) =>
        account.id !== props.value?.id ||
        accountLabel(account).toLowerCase().includes(input.toLowerCase())
      }
      allowsEmptyCollection
      disallowEmptySelection
      disabled={props.disabled}
      placeholder={t`Anonymous (unsigned)`}
      itemComponent={(item) => (
        <ComboboxItem item={item.item}>
          <ComboboxItemLabel>
            {accountLabel(item.item.rawValue)}
          </ComboboxItemLabel>
          <ComboboxItemIndicator />
        </ComboboxItem>
      )}
    >
      <label
        class="text-sm font-medium"
        for="refresh-account"
      >{t`Fetch as`}</label>
      <ComboboxControl>
        <ComboboxInput
          id="refresh-account"
          onInput={(event) => searchAccounts(event.currentTarget.value)}
        />
        <ComboboxTrigger type="button" />
        <Show when={props.value != null}>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={props.disabled}
            onClick={() => {
              props.onChange(null);
              resetSearch();
            }}
          >
            {t`Clear selection`}
          </Button>
        </Show>
      </ComboboxControl>
      <ComboboxContent class="max-h-64 overflow-y-auto" />
      <Show when={state() !== "idle"}>
        <p role="status" class="text-sm text-muted-foreground">
          {state() === "loading"
            ? t`Searching accounts…`
            : state() === "empty"
              ? t`No matching accounts`
              : t`Could not search accounts.`}
        </p>
      </Show>
    </Combobox>
  );
}

const refreshPageMutation = graphql`
  mutation refreshPageMutation($uri: String!, $fetchAsAccountId: ID) {
    refreshRemoteObject(input: { uri: $uri, fetchAsAccountId: $fetchAsAccountId }) {
      __typename
      ... on RefreshRemoteObjectPayload {
        actor {
          id
          rawName
          handle
        }
        post {
          id
          uuid
          actor {
            rawName
            handle
          }
        }
      }
      ... on InvalidInputError {
        inputPath
      }
      ... on NotAuthenticatedError {
        notAuthenticated
      }
      ... on NotAuthorizedError {
        notAuthorized
      }
    }
  }
`;

interface RefreshedActor {
  readonly rawName: string | null | undefined;
  readonly handle: string;
}

interface RefreshedPost {
  readonly uuid: string;
  readonly actor: {
    readonly rawName: string | null | undefined;
    readonly handle: string;
  };
}

export default function AdminRefreshPage() {
  const { t } = useLingui();
  const navigate = useNavigate();
  const data = createStablePreloadedQuery<refreshPageQuery>(
    refreshPageQuery,
    () => loadAdminRefreshPageQuery(),
  );
  const [commitRefresh] =
    createMutation<refreshPageMutation>(refreshPageMutation);
  const [uriInput, setUriInput] = createSignal("");
  const [signingAccount, setSigningAccount] =
    createSignal<SigningAccount | null>(null);
  const [submitting, setSubmitting] = createSignal(false);
  const [refreshedActor, setRefreshedActor] =
    createSignal<RefreshedActor | null>(null);
  const [refreshedPost, setRefreshedPost] = createSignal<RefreshedPost | null>(
    null,
  );

  function onSubmit(event: Event) {
    event.preventDefault();
    const uri = uriInput().trim();
    if (uri.length < 1 || submitting()) return;
    setRefreshedActor(null);
    setRefreshedPost(null);
    setSubmitting(true);
    commitRefresh({
      variables: { uri, fetchAsAccountId: signingAccount()?.id ?? null },
      onCompleted(response) {
        setSubmitting(false);
        const result = response.refreshRemoteObject;
        if (result.__typename === "RefreshRemoteObjectPayload") {
          setRefreshedActor(result.actor ?? null);
          setRefreshedPost(result.post ?? null);
          showToast({ title: t`Refreshed from origin.` });
        } else if (result.__typename === "InvalidInputError") {
          showToast({
            title:
              result.inputPath === "fetchAsAccountId"
                ? t`Could not sign as that account.`
                : t`Could not resolve that as a remote object.`,
            variant: "destructive",
          });
        } else if (result.__typename === "NotAuthenticatedError") {
          navigate("/sign?next=%2Fadmin%2Frefresh", { replace: true });
        } else {
          showToast({
            title: t`Only moderators can refresh remote objects.`,
            variant: "destructive",
          });
        }
      },
      onError(error) {
        setSubmitting(false);
        showToast({
          title: t`Failed to refresh from origin.`,
          description: import.meta.env.DEV ? error.message : undefined,
          variant: "destructive",
        });
      },
    });
  }

  return (
    <NarrowContainer class="p-4">
      <Title>{t`Hackers' Pub: Admin · Refresh remote object`}</Title>
      <Show keyed when={data()}>
        {(data) => (
          <Show
            keyed
            when={data.viewer?.moderator}
            fallback={
              data.viewer == null ? (
                <Navigate href="/sign?next=%2Fadmin%2Frefresh" />
              ) : (
                <Navigate href="/" />
              )
            }
          >
            {(_) => (
              <>
                <AdminTabs selected="refresh" />
                <h1 class="mb-4 mt-4 text-2xl font-semibold tracking-tight">
                  {t`Refresh remote object`}
                </h1>
                <Card>
                  <CardHeader>
                    <CardTitle>{t`Refresh a remote actor or post`}</CardTitle>
                    <CardDescription>
                      {t`Re-fetch a remote actor or post from its origin server and overwrite the cached copy. Enter a fediverse handle, profile URL, or ActivityPub IRI.`}
                    </CardDescription>
                  </CardHeader>
                  <CardContent class="space-y-4">
                    <form
                      class="flex flex-col gap-3 sm:flex-row sm:items-end"
                      on:submit={onSubmit}
                    >
                      <TextField class="grid flex-1 gap-1.5">
                        <TextFieldLabel for="refresh-uri">
                          {t`Handle, URL, or IRI`}
                        </TextFieldLabel>
                        <TextFieldInput
                          id="refresh-uri"
                          type="text"
                          placeholder="@user@example.com"
                          value={uriInput()}
                          onInput={(e) => setUriInput(e.currentTarget.value)}
                        />
                      </TextField>
                      <SigningAccountSelect
                        value={signingAccount()}
                        onChange={setSigningAccount}
                        disabled={submitting()}
                      />
                      <Button
                        type="submit"
                        disabled={submitting() || uriInput().trim().length < 1}
                      >
                        {submitting() ? t`Refreshing…` : t`Refresh`}
                      </Button>
                    </form>
                    <Show when={refreshedActor()}>
                      {(actor) => (
                        <p class="text-sm">
                          <span class="text-muted-foreground">
                            {t`Last refreshed:`}
                          </span>{" "}
                          <a class="underline" href={`/${actor().handle}`}>
                            {actor().rawName ?? actor().handle}
                          </a>{" "}
                          <span class="text-muted-foreground">
                            {actor().handle}
                          </span>
                        </p>
                      )}
                    </Show>
                    <Show when={refreshedPost()}>
                      {(post) => (
                        <p class="text-sm">
                          <span class="text-muted-foreground">
                            {t`Last refreshed:`}
                          </span>{" "}
                          <a
                            class="underline"
                            href={`/${post().actor.handle}/${post().uuid}`}
                          >
                            {t`Post by ${
                              post().actor.rawName ?? post().actor.handle
                            }`}
                          </a>
                        </p>
                      )}
                    </Show>
                  </CardContent>
                </Card>
              </>
            )}
          </Show>
        )}
      </Show>
    </NarrowContainer>
  );
}
