# Feed watch (`feed-watch`)

English | [简体中文](../zh-CN/guide/feed-watch.md)

The `feed-watch` plugin posts what is new: the new entries of an RSS or Atom feed, or the new releases of a GitHub repository. It runs as a scheduled job, compares with what it saw last time and stays silent when nothing changed. This page explains how to set up a job, what a report looks like, and how to move over from the two older plugins it replaces.

For plugins in general, see [Plugins](plugins.md).

## How it works

The plugin adds two **job templates** to **Automation → Scheduled jobs**:

| Template | What it reports |
| --- | --- |
| **Feed Watch: RSS / Atom** (`feed-watch-rss`) | New entries of a feed, with their links. |
| **Feed Watch: GitHub releases** (`feed-watch-releases`) | New published releases of a public repository, each with its tag, date and the first lines of its notes. |

A job created from a template runs on a schedule (daily at 09:00 unless you choose another) and posts into the conversation you pick.

- The **first run** records what exists and says so. It does not post the whole history.
- **Later runs** post only what is new since the last report, and post nothing when there is nothing new.
- What counts as "seen" is saved only after the report was delivered. If sending fails, the next run reports the same entries again instead of losing them.

No model is involved: a report is built from the feed itself and costs no tokens.

## Install and switch on

1. Open **Extensions → Marketplace**, find **Feed Watch** and choose **Install**.
2. Read the review. The plugin asks for the network (any host, because you choose the feeds) and for its two job templates. It uses no secrets. Its risk tier is **standard**.
3. Approve, then switch the plugin on under **Installed**.

## Watch a feed

Open **Automation → Scheduled jobs**, find the template **Feed Watch: RSS / Atom** and choose **Create job**.

| Setting | What to enter |
| --- | --- |
| **Feed URL** | The address of the RSS 2.0 or Atom feed. |
| **Report title** | Optional. The heading of the report; the feed's own title is used when you leave it empty. |

Choose the conversation to post into and the schedule. **Dry run** shows what the job would post without posting or saving anything. A report lists up to 15 new entries; a job created by asking the bot can set another number from 1 to 50 (`maxItems`).

The address must be a feed. A page that is not a feed fails the run and keeps what was seen before. A link in a feed that is not a web address is shown as plain text.

## Watch releases

Find the template **Feed Watch: GitHub releases** and choose **Create job**.

| Setting | What to enter |
| --- | --- |
| **GitHub repository** | `owner/name` of a public repository. |
| **Include pre-releases** | Off unless you switch it on. Drafts are never reported. |
| **Report title** | Optional. The repository name is used when you leave it empty. |

A run looks at the latest 20 releases and reports at most 10. It reads GitHub without a token, which is enough for a daily or hourly schedule.

To watch the security alerts, issues or pull requests of your own repositories, use the `github-watch` plugin instead: it works with a token and reads what a public feed does not show.

## Moving from `rss-watch` and `release-watch`

`feed-watch` replaces the two older plugins, which are now marked **deprecated**. They keep working, so there is no hurry, but new features go to `feed-watch` only.

What a job remembers cannot be carried over, so a moved job starts with a fresh baseline: its first run records what exists and reports nothing.

1. Install and switch on `feed-watch`. It can run beside the old plugins.
2. For each old job, create a new one from the matching `feed-watch` template with the same address or repository, conversation and schedule.
3. Run the new job once (**Run**) so it records its baseline.
4. Delete the old jobs, then uninstall `rss-watch` and `release-watch`.

## Troubleshooting

**The first report says only that a baseline was recorded.** That is by design: the first run never posts the history.

**The job runs but posts nothing.** Nothing is new. Use **Dry run** to see what the job reads.

**The run fails because the address is not a feed.** The address answers with a web page, not with RSS or Atom. Look for the feed link of the site (often `/feed`, `/rss.xml` or `/atom.xml`).

**The same entries are reported twice.** The report could not be delivered the first time, so the job did not mark them as seen. Check that the bot may still post in the conversation.

**GitHub answers with a rate limit.** Many jobs on one server share GitHub's limit for requests without a token. Spread the schedules or run them less often.

**The job fails after you set a proxy.** The plugin's requests follow your network settings and never fall back to a direct connection; check **System & Security → Network egress**.
