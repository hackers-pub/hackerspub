import { graphql } from "relay-runtime";
import { createSignal } from "solid-js";
import { createMutation } from "solid-relay";
import type { RefillFeedButton_request_Mutation } from "~/__generated__/RefillFeedButton_request_Mutation.graphql.ts";
import { Button } from "~/components/ui/button.tsx";
import { useLingui } from "~/lib/i18n/macro.ts";

const requestFeedRefillMutation = graphql`
  mutation RefillFeedButton_request_Mutation($input: RequestFeedRefillInput!) {
    requestFeedRefill(input: $input) {
      __typename
    }
  }
`;

interface RefillFeedButtonProps {
  accountId: string;
  username: string;
}

export function RefillFeedButton(props: RefillFeedButtonProps) {
  const { t } = useLingui();
  const [status, setStatus] = createSignal("");
  const [request, pending] = createMutation<RefillFeedButton_request_Mutation>(
    requestFeedRefillMutation,
  );

  function refill() {
    if (pending()) return;
    setStatus("");
    request({
      variables: { input: { accountId: props.accountId } },
      onCompleted({ requestFeedRefill }) {
        switch (requestFeedRefill?.__typename) {
          case "RequestFeedRefillPayload":
            setStatus(t`Home feed refill queued.`);
            break;
          case "NotAuthenticatedError":
            setStatus(t`Your session expired. Sign in again to continue.`);
            break;
          case "NotAuthorizedError":
            setStatus(t`You are not authorized to refill home feeds.`);
            break;
          case "InvalidInputError":
            setStatus(t`That account could not be found.`);
            break;
          default:
            setStatus(t`Could not queue the feed refill. Try again.`);
        }
      },
      onError() {
        setStatus(t`Could not queue the feed refill. Try again.`);
      },
    });
  }

  const limit = () =>
    t`Adds up to 200 posts from the 100 most recently followed accounts.`;
  return (
    <div>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={refill}
        disabled={pending()}
        aria-label={t`Refill home feed for @${props.username}`}
        aria-description={limit()}
        title={limit()}
      >
        {t`Refill home feed`}
      </Button>
      <p role="status" class="text-sm text-muted-foreground">
        {status()}
      </p>
    </div>
  );
}
