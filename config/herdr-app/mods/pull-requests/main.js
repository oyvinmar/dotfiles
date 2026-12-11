// @ts-check
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState } from "gpui-base";
import { exec, theme, run, props, settings, shared, setShared, openOverlay, closeOverlay, notify, window } from "herdr";

/** How often to refresh: often while the window is in front, gently behind
 *  other apps, not at all while it's hidden. A tick checks which applies. */
const POLL_ACTIVE_MS = 10_000;
const POLL_BACKGROUND_MS = 60_000;
const TICK_MS = 2_000;
/** Bumped by the merge dialog so the panel refreshes right away. */
const MERGED_KEY = "pull-requests.merged";
/** GitHub's refusal to merge a stacked PR through GraphQL (`gh pr merge`). */
const STACKED = /part of a stack|asynchronous merge/i;
/** GitHub's primary or secondary rate limit. */
const RATE_LIMITED = /rate limit/i;

/**
 * Squash-merges through the async REST API, the only way to merge a stacked PR
 * (it merges the open PRs below it in the stack too). It has no auto-merge, so
 * this waits for GitHub to merge or enqueue it and throws if that fails.
 */
async function mergeAsync(repo, number, body, cx) {
  const path = `repos/${repo}/pulls/${number}/merge-async`;
  const api = async (args) => {
    const r = await exec("gh", ["api", ...args]);
    let json = null;
    try { json = JSON.parse(r.stdout); } catch { /* not JSON: reported below */ }
    // 409: a merge is already pending; its body describes that one.
    if (r.code !== 0 && json?.details?.uuid == null) {
      throw new Error(json?.message ?? (r.stderr || r.stdout || "merge-async failed").trim());
    }
    return json;
  };
  let res = await api(["-X", "PUT", path, "-f", "merge_method=squash", "-f", `commit_message=${body}`]);
  const uuid = res?.details?.uuid;
  for (let i = 0; res?.status === "pending" && uuid && i < 40; i++) {
    await cx.sleep(1500);
    res = await api([`${path}/${uuid}`]);
  }
  if (res?.status === "failed") throw new Error(res.details?.message ?? "GitHub could not merge the stack");
}

/**
 * A PR's place in a GitHub stack, from its `stackEntry` and `stack` fields:
 * `{ position, size, below }` or null. `below` is the open PRs under it,
 * which merging it merges too.
 */
function stackOf(pr) {
  const position = pr.stackEntry?.position;
  if (!pr.stack || position == null) return null;
  const below = (pr.stack.entries?.nodes ?? [])
    .filter(e => e.position < position && e.pullRequest?.state === "OPEN")
    .sort((a, b) => a.position - b.position)
    .map(e => ({ number: e.pullRequest.number, title: e.pullRequest.title }));
  return { position, size: pr.stack.size, below };
}

function stackTooltip(stack) {
  const place = `${stack.position} of ${stack.size} in a stack`;
  if (!stack.below.length) return `${place} · nothing open below it`;
  return `${place} · merging also merges ${stack.below.map(b => `#${b.number}`).join(", ")}`;
}

const LINK = /\[[^\]]*\]\([^)]*\)/;
const EMPTY_PLACEHOLDER = /^\s*(?:[-*]\s+)?(?:\*\*)?(?:Jira|Figma)(?:\*\*)?\s*:\s*(?:\*\*)?\s*$/i;

/** The PR description as a squash commit body: without HTML comments and
 *  the bot link under each (`<!-- Cloudflare preview -->` + `[Open preview](…)`),
 *  and without `Jira:` / `Figma:` lines left empty. */
function cleanBody(body) {
  const text = (body ?? "").replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?-->/g, "\u0000");
  const out = [];
  // "wait": a comment-only line was dropped; "link": dropping the link paragraph under it.
  let drop = null;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\u0000/g, "").trimEnd();
    if (raw.includes("\u0000") && !line.trim()) { drop = "wait"; continue; }
    if (drop) {
      if (!line.trim()) { if (drop === "link") drop = null; out.push(""); continue; }
      if (LINK.test(line)) { drop = "link"; continue; }
      drop = null;
    }
    if (EMPTY_PLACEHOLDER.test(line)) continue;
    out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** A preview deploy linked from the description, e.g. the Cloudflare bot's
 *  `☁️ [Open preview](https://pr-123-….workers.dev)`, or null. */
function previewUrl(body) {
  return (body ?? "").match(/\[[^\]]*\bpreview\b[^\]]*\]\((https?:\/\/[^)\s]+)\)/i)?.[1] ?? null;
}

const FAILED = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE", "ACTION_REQUIRED", "ERROR"]);
const PASSED = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);

/** One check's outcome: success | failure | pending.
 *  CheckRun (Actions) has status + conclusion; StatusContext (commit
 *  statuses, e.g. Chromatic) has only state. */
function checkOutcome(c) {
  const result = c.__typename === "StatusContext" ? c.state
    : c.status === "COMPLETED" ? c.conclusion
    : null;
  if (FAILED.has(result)) return "failure";
  if (PASSED.has(result)) return "success";
  return "pending";
}

/** Only the newest run of each check (workflow + name), as GitHub counts them:
 *  a workflow re-triggered by e.g. adding a label leaves its superseded,
 *  possibly failed, run in the rollup. A run not yet started is the newest. */
function latestChecks(checks) {
  const started = (c) => c.__typename === "StatusContext"
    ? Date.parse(c.startedAt ?? c.createdAt ?? "") || 0
    : c.startedAt ? Date.parse(c.startedAt) || 0 : Infinity;
  const latest = new Map();
  for (const c of checks ?? []) {
    const key = `${c.workflowName ?? ""}\n${c.name ?? c.context ?? ""}`;
    const prev = latest.get(key);
    if (!prev || started(c) >= started(prev)) latest.set(key, c);
  }
  return [...latest.values()];
}

/** The failed checks, deduplicated, as { name, workflow, url } sorted by name. */
function failedChecks(checks) {
  const seen = new Map();
  for (const c of latestChecks(checks)) {
    if (checkOutcome(c) !== "failure") continue;
    const name = c.name ?? c.context ?? "Unnamed check";
    const url = c.detailsUrl ?? c.targetUrl ?? null;
    seen.set(`${name}\n${url}`, { name, workflow: c.workflowName ?? null, url });
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

/** The GitHub Actions runs behind failed checks, from their links
 *  (`…/actions/runs/<id>/job/…`). Other checks (Chromatic) can't be re-run here. */
function failedRunIds(failed) {
  return [...new Set(failed.map(c => c.url?.match(/\/actions\/runs\/(\d+)/)?.[1]).filter(Boolean))];
}

/** Re-runs each run's failed jobs and the jobs that depend on them; a toast says why if any can't. */
async function rerunFailed(repo, runIds) {
  const results = await Promise.all(runIds.map(id =>
    exec("gh", ["run", "rerun", id, "--failed", "--repo", repo])
      .catch(e => ({ code: 1, stdout: "", stderr: e.message ?? String(e) }))));
  const errors = results.filter(r => r.code !== 0).map(r => (r.stderr || r.stdout).trim());
  if (errors.length) notify({ title: "Couldn't re-run failed jobs", body: errors.join("\n"), level: "error" });
}

/** Collapse all checks into one rollup: success | failure | pending | null.
 *  A failure wins over checks still running, as on GitHub. */
function rollup(checks) {
  if (!checks?.length) return null;
  const outcomes = latestChecks(checks).map(checkOutcome);
  if (outcomes.includes("failure")) return "failure";
  if (outcomes.includes("pending")) return "pending";
  return "success";
}

function ciColor(status, t) {
  if (status === "success") return t.ansi2;
  if (status === "failure") return t.ansi1;
  if (status === "pending") return t.ansi3;
  return t.dim;
}

/** The segmented control's lists. "review" is GitHub's own Review requests list:
 *  asked of me by name or through one of my teams. */
const LISTS = {
  // `null`: from viewer.pullRequests, not search, whose index lags new and closed PRs.
  mine: { label: "Mine", query: null, empty: "No open pull requests" },
  review: { label: "Review requested", query: "review-requested:@me", empty: "No reviews requested" },
};
const TABS = /** @type {const} */ (["mine", "review"]);
const TAB_KEY = "pull-requests.tab";

const PR_FIELDS = `
  id number title body url state isDraft reviewDecision
  repository { nameWithOwner } author { login }
  stackEntry { position }
  stack { size entries(first: 50) { nodes { position pullRequest { number title state } } } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`;

/** The per-check detail, fetched only for PRs whose rollup is failing (it may be
 *  a superseded run; a pending rollup has no failure to hide):
 *  ~70 contexts per PR made the list query take 4-7 s. */
const CHECK_FIELDS = `
  id commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
    __typename
    ... on CheckRun { name status conclusion startedAt detailsUrl checkSuite { workflowRun { workflow { name } } } }
    ... on StatusContext { context state targetUrl createdAt }
  } } } } } }`;

async function graphql(query) {
  const r = await exec("gh", ["api", "graphql", "-f", `query=${query}`]);
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* reported below */ }
  if (r.code !== 0 || !json?.data) {
    throw new Error(json?.errors?.[0]?.message ?? json?.message ?? (r.stderr || r.stdout || "gh api graphql failed").trim());
  }
  return json.data;
}

/** Stands in for the checks of a PR whose rollup needs no detail. */
const STAND_IN = {
  SUCCESS: [{ __typename: "CheckRun", name: "rollup", status: "COMPLETED", conclusion: "SUCCESS" }],
  PENDING: [{ __typename: "CheckRun", name: "rollup", status: "IN_PROGRESS", conclusion: null }],
  EXPECTED: [{ __typename: "CheckRun", name: "rollup", status: "QUEUED", conclusion: null }],
};

/** A check context in the shape `gh pr view --json statusCheckRollup` gives. */
function toCheck(c) {
  return c.__typename === "CheckRun"
    ? { ...c, workflowName: c.checkSuite?.workflowRun?.workflow?.name ?? null }
    : { ...c, startedAt: c.createdAt };
}

/**
 * Every list's open PRs (up to 30 each) with CI, review state and stack, in one
 * GraphQL request: `{ mine: [...], review: [...] }`. A request per PR, all at
 * once, tripped GitHub's secondary rate limit. Throws if the request fails.
 */
async function loadPrs(onList) {
  const lists = TABS.map(tab => LISTS[tab].query
    ? `${tab}: search(query: ${JSON.stringify(`is:pr is:open ${LISTS[tab].query}`)}, type: ISSUE, first: 30) { nodes { ...pr } }`
    : `${tab}: viewer { pullRequests(states: OPEN, first: 30, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { ...pr } } }`);
  const raw = await graphql(`query { ${lists.join("\n")} }\nfragment pr on PullRequest { ${PR_FIELDS} }`);
  const data = Object.fromEntries(TABS.map(tab => [tab, {
    // Search can still list a PR merged or closed a moment ago.
    nodes: (raw[tab]?.pullRequests?.nodes ?? raw[tab]?.nodes ?? []).filter(pr => pr?.number != null && pr.state === "OPEN"),
  }]));
  const rollupState = (pr) => pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null;
  const failing = (pr) => ["FAILURE", "ERROR"].includes(rollupState(pr));
  const shape = (details) => Object.fromEntries(TABS.map(tab => [tab, (data[tab]?.nodes ?? [])
    .map(({ id, commits, stackEntry, stack, ...pr }) => ({
      ...pr,
      statusCheckRollup: details.get(id) ?? STAND_IN[rollupState({ commits })] ?? null,
      stack: stackOf({ stackEntry, stack }),
    }))]));
  onList?.(shape(new Map())); // the list shows now; the check details follow
  // Second request: contexts for failing PRs (a real failure, or a superseded failed run).
  const ids = [...new Set(TABS.flatMap(tab => (data[tab]?.nodes ?? [])
    .filter(pr => pr?.id && failing(pr)).map(pr => pr.id)))];
  const details = new Map();
  if (ids.length) {
    const d = await graphql(`query { nodes(ids: ${JSON.stringify(ids)}) { ... on PullRequest { ${CHECK_FIELDS} } } }`);
    for (const n of d.nodes ?? []) if (n?.id) details.set(n.id, (n.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? []).map(toCheck));
  }
  return shape(details);
}

export default class PullRequests extends View {
  init(_props, cx) {
    if (props()?.failed) return; // the checks popover: no polling
    if (props()?.merge) return this.initMergeDialog(cx);
    this.mergedSeen = shared(MERGED_KEY);
    this.tab = localStorage.getItem(TAB_KEY) === "review" ? "review" : "mine";
    // Both lists load on every refresh, so switching shows them at once and both counts are current.
    this.lists = { mine: { prs: [], error: null }, review: { prs: [], error: null } };
    this.loading = true;
    this.acting = {}; // action key -> true while a gh action is in flight
    this.fetching = 0; // refreshes in flight
    this.spinning = 0; // of those, ones asked for (button, action): the refresh icon spins meanwhile
    this.backoffMs = 0;
    this.backoffUntil = 0;
    this.lastRefresh = 0;
    this.wasActive = window()?.active ?? false;
    cx.timer.every(TICK_MS, (cx) => this.tick(cx));
    this.refresh(cx);
  }

  /** Polls when due for the window's state, and at once when it comes to the front. */
  tick(cx) {
    const w = window();
    const active = w?.active ?? false;
    const cameForward = active && !this.wasActive;
    this.wasActive = active;
    if (!w?.visible) return;
    const every = active ? POLL_ACTIVE_MS : POLL_BACKGROUND_MS;
    if (cameForward || Date.now() - this.lastRefresh >= every) this.refresh(cx, true);
  }

  /** `poll`: from the timer, which skips while a refresh runs or GitHub has rate-limited us.
   *  A poll doesn't spin the refresh icon: it runs often and the list updates in place. */
  refresh(cx, poll = false) {
    if (poll && (this.fetching > 0 || Date.now() < this.backoffUntil)) return;
    this.lastRefresh = Date.now();
    this.fetching++;
    if (!poll) this.spinning++;
    // Everything that can throw runs in the task, whose `finally` undoes the counts:
    // a count left up spins the icon forever and skips every poll.
    cx.spawn(async (cx) => {
      try {
        cx.notify();
        const apply = (lists, partial) => {
          for (const tab of TABS) {
            // Until the details arrive, keep the checks from the last refresh instead of blanking the dots.
            const old = new Map(this.lists[tab].prs.map(p => [`${p.repository?.nameWithOwner}#${p.number}`, p.statusCheckRollup]));
            const prs = partial
              ? lists[tab].map(p => p.statusCheckRollup ? p : { ...p, statusCheckRollup: old.get(`${p.repository?.nameWithOwner}#${p.number}`) ?? [] })
              : lists[tab];
            this.lists[tab] = { prs, error: null };
          }
          this.loading = false;
          cx.notify();
        };
        apply(await loadPrs((l) => apply(l, true)), false);
        this.backoffMs = 0;
      } catch (e) {
        const error = e.message ?? String(e);
        for (const tab of TABS) this.lists[tab].error = error;
        // Rate-limited: wait 1, 2, 4… up to 15 minutes before polling again.
        if (RATE_LIMITED.test(error)) {
          this.backoffMs = Math.min(Math.max(this.backoffMs * 2, 60_000), 15 * 60_000);
          this.backoffUntil = Date.now() + this.backoffMs;
        }
      } finally {
        this.loading = false;
        this.fetching--;
        if (!poll) this.spinning--;
        this.lastRefresh = Date.now(); // the interval runs from the end of a refresh
        cx.notify();
      }
    });
  }

  selectTab(tab, cx) {
    this.tab = tab;
    localStorage.setItem(TAB_KEY, tab);
    cx.notify();
  }

  /** Runs a gh action, then refreshes. In a task: the click's `cx` is stale after an `await`. */
  action(label, fn, cx) {
    if (this.acting[label]) return;
    this.acting[label] = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try { await fn(); } finally {
        this.acting[label] = false;
        this.refresh(cx);
      }
    });
  }

  /** Merge dialog: the squash commit's description, editable, then `gh pr merge`
   *  (the async merge API for a stacked PR). */
  initMergeDialog(cx) {
    const t = theme();
    this.busy = false;
    this.mergeError = null;
    this.editor = EditorState.new({
      language: "markdown", value: props().merge.body,
      soft_wrap: true, line_numbers: false, folding: false,
      font_family: /** @type {string | undefined} */ (settings().font_family),
      syntax: { heading: t.ansi4, strong: t.foreground, code: t.ansi2, quote: t.dim, list: t.ansi5, link: t.ansi6 },
    });
    this.editor.on("submit", (_e, cx) => this.merge(cx));
    this.editor.focus();
    cx.timer.after(600, () => this.editor.focus()); // as the shipped prompt does, once the dialog has settled
    this.handle = cx.focus_handle();
  }

  merge(cx) {
    if (this.busy) return;
    const { merge, overlay } = props();
    this.busy = true;
    this.mergeError = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const body = this.editor.value();
        if (merge.stack) {
          await mergeAsync(merge.repo, merge.number, body, cx);
        } else {
          const r = await exec("gh", ["pr", "merge", String(merge.number), "--repo", merge.repo,
            "--squash", "--auto", "--body", body]);
          if (r.code !== 0) {
            const message = (r.stderr || r.stdout || "gh pr merge failed").trim();
            // Stacked since the last refresh, or its stack couldn't be fetched.
            if (!STACKED.test(message)) throw new Error(message);
            await mergeAsync(merge.repo, merge.number, body, cx);
          }
        }
        setShared(MERGED_KEY, Date.now());
        closeOverlay(overlay);
      } catch (e) {
        this.mergeError = e.message ?? String(e);
        this.busy = false;
        cx.notify();
      }
    });
  }

  mergeKey(e, cx) {
    if (e.keystroke === "escape" && !this.busy) { closeOverlay(props().overlay); cx.stop_propagation(); }
    if (e.keystroke === "cmd-enter") { this.merge(cx); cx.stop_propagation(); }
  }

  mergeDialog(t) {
    const { merge, overlay } = props();
    const below = merge.stack?.below ?? [];
    const button = (id, text, primary, action) => h_flex().id(id).h(32).px(14).items_center().rounded(8)
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium()
      .when(this.busy, el => el.opacity(0.6))
      .when(!this.busy, el => el.cursor_pointer().hover(s => s.opacity(0.88)).on_click(action))
      .child(text);
    return v_flex().id("merge-root").track_focus(this.handle).on_key_down((e, cx) => this.mergeKey(e, cx))
      .size_full().p(18).bg(t.popover).text_color(t.foreground)
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().text_size(15).font_semibold().child(`Squash and merge #${merge.number}`))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(div().pt(4).text_size(12.5).text_color(t.muted).truncate().child(merge.title))
      .when(below.length > 0, el => el.child(v_flex().mt(14).px(10).py(8).gap(4).rounded(8)
        .border_1().border_color(t.border).bg(t.raised).text_size(12)
        .child(div().text_color(t.ansi3).font_medium()
          .child(`Also merges ${below.length === 1 ? "the PR" : `${below.length} PRs`} below it in the stack`))
        .children(below.map(b => h_flex().gap(6).min_w(0)
          .child(div().flex_none().text_color(t.dim).child(`#${b.number}`))
          .child(div().truncate().text_color(t.muted).child(listTitle(b.title)))))))
      .child(div().pt(16).pb(7).text_size(11.5).text_color(t.dim).child("Commit description"))
      .child(v_flex().flex_1().min_h(0).p(10).rounded(9).border_1().border_color(t.input).bg(t.background)
        .child(Editor.new(this.editor).text_size(13).flex_1().min_h(0)))
      .when(Boolean(this.mergeError), el => el.child(
        div().pt(8).text_size(12).text_color(t.ansi1).child(this.mergeError)))
      .child(h_flex().pt(16).gap(8).items_center()
        .child(div().flex_1().text_size(11.5).text_color(t.dim).child(merge.stack
          ? "Stacked: no auto-merge, merges now · ⌘↵"
          : "Merges when required checks pass · ⌘↵"))
        .child(button("merge-cancel", "Cancel", false, () => closeOverlay(overlay)))
        .child(button("merge-confirm", this.busy ? "Merging…"
          : below.length ? `Squash and merge ${below.length + 1} PRs` : "Squash and merge", true,
          (_e, cx) => this.merge(cx))));
  }

  /** Popover opened from a red dot: each failed check, linking to its run. */
  checksPopover(t) {
    const { failed, pr, overlay } = props();
    return v_flex().id("checks-root").size_full().bg(t.popover)
      .child(
        h_flex().w_full().h(32).px(12).items_center().flex_none()
          .border_b(1).border_color(t.border)
          .text_size(12).font_semibold().text_color(t.foreground)
          .child(`${failed.length} failing check${failed.length === 1 ? "" : "s"} · ${pr}`)
      )
      .child(
        div().id("checks-scroll").flex_1().overflow_y_scrollbar().py(4).children(
          failed.map((c, i) =>
            h_flex().id(`check-${i}`).w_full().px(12).py(6).gap(8).items_center()
              .when(Boolean(c.url), el => el.cursor_pointer()
                .hover(s => s.bg(t.hover))
                .on_click(() => { closeOverlay(overlay); exec("open", [c.url]); }))
              .child(div().size(7).rounded(4).flex_none().bg(t.ansi1))
              .child(
                v_flex().flex_1().min_w(0)
                  .child(div().truncate().text_size(13).text_color(t.foreground).child(c.name))
                  .when(Boolean(c.workflow), el => el.child(
                    div().truncate().text_size(11).text_color(t.dim).child(c.workflow)))
              )
              .child(div().flex_none().text_size(12).text_color(t.muted).child(c.url ? "↗" : ""))
          )
        )
      );
  }

  render(cx) {
    const t = theme();
    if (props()?.failed) return this.checksPopover(t);
    if (props()?.merge) return this.mergeDialog(t);

    // The merge dialog bumped this: show the merge without waiting for the poll.
    const merged = shared(MERGED_KEY);
    // refresh() notifies, which is illegal during render: defer it to a timer task.
    if (merged !== this.mergedSeen) {
      this.mergedSeen = merged;
      cx.timer.after(0, (cx) => this.refresh(cx));
    }

    // Sized and styled like the terminal pane header (the `pane` mod at 30px).
    const iconButton = (id, icon, tip, onClick, spinning = false) =>
      div().id(id).flex_none().p(3).rounded(4)
        .text_color(t.dim).cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
        .tooltip(tip).on_click(onClick)
        .child(spinning ? svg(icon).size(14).spin(900) : svg(icon).size(14));

    const header = h_flex().h(30).flex_none().px(10).gap(8).items_center()
      .text_size(12)
      .child(div().flex_1().truncate().font_medium().text_color(t.foreground).child("Pull requests"))
      .child(iconButton("pr-refresh", "mods/pull-requests/refresh.svg", "Refresh",
        (_e, cx) => this.refresh(cx), this.spinning > 0))
      .child(iconButton("pr-close", "mods/pane/close.svg", "Hide · ⌘⇧H",
        () => run("layout.hide", { id: "prs" })));

    // Mine | Review requested, each with its count once loaded.
    const segment = (tab) => {
      const active = this.tab === tab;
      return h_flex().id(`tab-${tab}`).flex_1().min_w(0).h(22).px(6).gap(5)
        .items_center().justify_center().rounded(5).border_1()
        .text_size(11.5).font_medium()
        .border_color(active ? t.border : "#00000000").bg(active ? t.raised : "#00000000")
        .text_color(active ? t.foreground : t.muted)
        .when(!active, el => el.cursor_pointer().hover(s => s.text_color(t.foreground))
          .on_click((_e, cx) => this.selectTab(tab, cx)))
        .child(div().truncate().child(LISTS[tab].label))
        .when(!this.loading, el => el.child(div().flex_none().text_color(t.dim)
          .child(String(this.lists[tab].prs.length))));
    };
    const tabs = h_flex().flex_none().mx(10).mb(4).p(2).gap(2).rounded(7).bg(t.hover)
      .children(TABS.map(segment));

    const card = (body) => v_flex().id("pr-root").size_full().min_h(0)
      .overflow_hidden().bg(t.background).border_l(1).border_color(t.border)
      .text_color(t.foreground).text_size(13)
      .child(header)
      .child(tabs)
      .child(body);
    const notice = (title, detail) => v_flex().flex_1().p(20).gap(4).items_center().justify_center()
      .child(div().text_size(12.5).text_color(t.muted).child(title))
      .when(Boolean(detail), el => el.child(div().text_size(11.5).text_color(t.dim).child(detail)));

    const { prs, error } = this.lists[this.tab];
    const mine = this.tab === "mine";
    if (this.loading && !prs.length) return card(notice("Loading pull requests…"));
    // A failed refresh with a list already shown (a network blip) keeps the list, with the error above it.
    if (error && !prs.length) return card(notice("Couldn't load pull requests", error));
    if (!prs.length) return card(notice(LISTS[this.tab].empty));

    const byRepo = new Map();
    for (const pr of prs) {
      const repo = pr.repository.nameWithOwner;
      if (!byRepo.has(repo)) byRepo.set(repo, []);
      byRepo.get(repo).push(pr);
    }

    const rows = [];
    for (const [repo, prs] of byRepo) {
      rows.push(
        h_flex().id(`repo-${repo}`).px(8).pt(rows.length ? 14 : 6).pb(4).gap(6).items_center()
          .text_size(11.5).font_medium().text_color(t.dim)
          .child(div().truncate().child(repo.split("/")[1]))
          .child(div().child(String(prs.length)))
      );
      for (const pr of prs) rows.push(this.prRow(pr, repo, t, mine));
    }

    const stale = error && div().id("pr-stale").flex_none().mx(10).mb(2).px(8).py(4).rounded(6)
      .bg(t.hover).text_size(11).text_color(t.ansi3).truncate().tooltip(error)
      .child("Couldn't refresh · showing the last list");
    return card(
      v_flex().flex_1().min_h(0)
        .when(Boolean(stale), el => el.child(stale))
        .child(v_flex().id("pr-list").flex_1().min_h(0).overflow_y_scrollbar().p(6).gap(2).children(rows))
    );
  }

  /** A PR's row. `mine`: with my actions (Re-run failed, Ready, Merge); a review
   *  request gets only Open, and its author instead. */
  prRow(pr, repo, t, mine) {
    const key = `${repo}#${pr.number}`;
    const ci = rollup(pr.statusCheckRollup);
    const review = pr.isDraft ? { label: "Draft", color: t.muted, neutral: true }
      : REVIEW[pr.reviewDecision] ? { ...REVIEW[pr.reviewDecision], color: t[REVIEW[pr.reviewDecision].color] }
      : null;
    const failed = ci === "failure" ? failedChecks(pr.statusCheckRollup) : [];
    const failedRuns = failedRunIds(failed);
    const preview = previewUrl(pr.body);

    const dot = div().id(`ci-${key}`).flex().size(16).mt(1).flex_none().items_center().justify_center()
      .rounded(5).tooltip(ciTooltip(ci, failed.length))
      .child(ci ? div().size(8).rounded(4).bg(ciColor(ci, t))
        : div().w(8).h(2).rounded(1).bg(t.dim))
      .when(ci === "failure", el => el.cursor_pointer().hover(s => s.bg(t.hover))
        .on_click(() => openOverlay({
          mod: "pull-requests", kind: "popup", width: 340,
          // header + list padding + rows (two lines with a workflow name)
          height: Math.min(33 + 8 + failed.reduce((h, c) => h + (c.workflow ? 52 : 36), 0), 420),
          props: { failed, pr: `#${pr.number}` },
        })));

    const chip = review && div().flex().flex_none().h(18).px(6).items_center().rounded(5)
      .bg(review.neutral ? t.hover : tint(review.color)).text_color(review.color)
      .text_size(10.5).font_semibold().child(review.label);

    const stackChip = pr.stack && div().id(`stack-${key}`).flex().flex_none().h(18).px(6).items_center()
      .rounded(5).bg(t.hover).text_color(pr.stack.below.length ? t.ansi3 : t.muted)
      .text_size(10.5).font_semibold().tooltip(stackTooltip(pr.stack))
      .child(`Stack ${pr.stack.position}/${pr.stack.size}`);

    const actions = [
      actionButton(`open-${key}`, "Open", "open", t, {
        onClick: () => exec("open", [pr.url]),
      }),
      preview && actionButton(`preview-${key}`, "Preview", "preview", t, {
        tooltip: preview,
        onClick: () => exec("open", [preview]),
      }),
      mine && failedRuns.length > 0 && actionButton(`rerun-${key}`, "Re-run failed", "refresh", t, {
        busy: !!this.acting[`rerun-${key}`],
        tooltip: `Re-run the failed jobs in ${failedRuns.length === 1 ? "its workflow run" : `${failedRuns.length} workflow runs`}`,
        onClick: (_e, cx) => this.action(`rerun-${key}`, () => rerunFailed(repo, failedRuns), cx),
      }),
      mine && pr.isDraft && actionButton(`ready-${key}`, "Ready", "ready", t, {
        busy: !!this.acting[`ready-${key}`],
        tooltip: "Mark ready for review",
        onClick: (_e, cx) => this.action(`ready-${key}`, () =>
          exec("gh", ["pr", "ready", String(pr.number), "--repo", repo]), cx),
      }),
      mine && !pr.isDraft && pr.reviewDecision === "APPROVED" && actionButton(`merge-${key}`, "Merge", "merge", t, {
        primary: true,
        onClick: () => openOverlay({
          mod: "pull-requests", kind: "dialog", modal: true, width: 640,
          // room for the stacked PRs that merge along with it
          height: 520 + (pr.stack?.below.length ? Math.min(46 + 20 * pr.stack.below.length, 160) : 0),
          props: { merge: { number: pr.number, repo, title: pr.title, body: cleanBody(pr.body), stack: pr.stack } },
        }),
      }),
    ].filter(Boolean);

    return h_flex().id(`pr-${key}`).w_full().px(8).py(9).gap(8).items_start().rounded(8)
      .hover(s => s.bg(t.hover))
      .child(dot)
      .child(v_flex().flex_1().min_w(0).gap(6)
        .child(div().text_size(13).font_medium().text_color(t.foreground).child(listTitle(pr.title)))
        .child(h_flex().gap(6).items_center().min_w(0)
          .child(div().min_w(0).truncate().text_size(11.5).text_color(t.dim)
            .child(!mine && pr.author?.login ? `#${pr.number} · ${pr.author.login}` : `#${pr.number}`))
          .when(Boolean(chip), el => el.child(chip))
          .when(Boolean(stackChip), el => el.child(stackChip)))
        .child(h_flex().gap(7).pt(1).children(actions)));
  }
}

/** The title as listed: without the repo's "[No Jira Issue]" prefix, which says nothing. */
function listTitle(title) {
  return title.replace(/^\s*\[no jira issue\]\s*/i, "") || title;
}

/** Review states worth a chip; the color is a theme color name. */
const REVIEW = {
  APPROVED: { label: "Approved", color: "ansi2" },
  CHANGES_REQUESTED: { label: "Changes requested", color: "ansi1" },
  REVIEW_REQUIRED: { label: "In review", color: "ansi3" },
};

/** A theme color (#rrggbb) at 15% for a chip's background. */
function tint(color) {
  return /^#[0-9a-f]{6}$/i.test(color) ? `${color}26` : color;
}

function ciTooltip(ci, failing) {
  if (ci === "success") return "All checks passed";
  if (ci === "failure") return `${failing} failing check${failing === 1 ? "" : "s"} · click to see them`;
  if (ci === "pending") return "Checks running";
  return "No checks";
}

/** A row button in the merge dialog's style, a size smaller. */
function actionButton(id, label, icon, t, { primary = false, busy = false, tooltip = null, onClick }) {
  return h_flex().id(id).h(22).px(7).gap(4).items_center().rounded(6)
    .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
    .text_color(primary ? t.solid_foreground : t.foreground).text_size(11.5).font_medium()
    .when(Boolean(tooltip), el => el.tooltip(tooltip))
    .when(busy, el => el.opacity(0.6))
    .when(!busy, el => el.cursor_pointer().hover(s => s.opacity(0.88)).on_click(onClick))
    .child(svg(`mods/pull-requests/${icon}.svg`).size(11).flex_none())
    .child(busy ? `${label}…` : label);
}
