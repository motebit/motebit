/**
 * The bearer a daemon posts a served task's receipt with
 * (`POST /agent/:id/task/:taskId/result`).
 *
 * A configured operator master token comes FIRST, as on desktop: a relay run
 * with device auth disabled (`MOTEBIT_ENABLE_DEVICE_AUTH=false`) refuses
 * every device token on this route, and there the master token is the only
 * bearer that works — the one main sent. Otherwise the daemon mints the
 * route's audience, `task:result`, with the key in hand; before #827 it sent
 * the master token or nothing, so without one no served receipt reached the
 * relay. `null` when there is neither (the post then goes unauthenticated
 * and is refused, as before).
 */
export async function taskResultBearer(opts: {
  masterToken: string | null | undefined;
  mintTaskResult: (() => Promise<string>) | null;
}): Promise<string | null> {
  const { masterToken, mintTaskResult } = opts;
  if (masterToken != null && masterToken !== "") return masterToken;
  if (mintTaskResult != null) return mintTaskResult();
  return null;
}

/** What {@link postTaskResult} did with a served task's receipt. */
export type TaskResultPost =
  | { readonly posted: true; readonly status: number }
  | { readonly posted: false; readonly reason: string };

/**
 * POST a served task's receipt to the relay with the bearer from
 * {@link taskResultBearer} — the one door both daemon receipt posts
 * (`motebit run` and `motebit serve`) go through (#1300).
 *
 * With no bearer the post is SKIPPED, not sent: the relay's result route
 * refuses any request without `Authorization: Bearer …`
 * (`AUTH_MISSING_TOKEN`), so the request could only fail, and the old run
 * path interpolated `null` into the header — the relay read the literal
 * `Bearer null` as a bad credential instead of a missing one. The caller
 * logs the returned reason so the operator learns why no receipt reached
 * the relay.
 */
export async function postTaskResult(opts: {
  resultUrl: string;
  receipt: unknown;
  bearer: string | null;
  fetchImpl?: typeof fetch;
}): Promise<TaskResultPost> {
  const { resultUrl, receipt, bearer } = opts;
  if (bearer == null || bearer === "") {
    return {
      posted: false,
      reason:
        "no credential to post the receipt with (set an operator token, or a device_id so a task:result token can be minted); the relay refuses an unauthenticated receipt",
    };
  }
  const doFetch = opts.fetchImpl ?? fetch;
  const res = await doFetch(resultUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${bearer}`,
    },
    body: JSON.stringify(receipt),
  });
  return { posted: true, status: res.status };
}
