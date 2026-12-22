# manysales-triage-bot

Telegram team group → Claude → Jira. The bot records every message (and photo) in the allowed group — the Bot API keeps no history — and on a trigger reads the recent chat, looks at the screenshots, and files Jira tickets with the screenshots attached. It answers in the chat with the links. Reply to that answer with more details and it updates the tickets; `/close` or `/cancel` closes them.

Built for the [manysales](https://manysales.pro) team chat; nothing in it is specific to manysales — the product description, Jira project and trigger words are all settings.

## Trigger
- `/ticket` (or any command in `TRIGGER_COMMANDS`), optionally with a note: `/ticket login fails on Android`.
- a mention of the bot, or any phrase in `TRIGGER_PHRASES` anywhere in a message (useful for non-Latin words, which Telegram doesn't allow in command names).
- Sent **as a reply**, the window starts at the replied-to message; otherwise it is the last `CONTEXT_MESSAGES` (50) messages.
- **Replying to the bot's own ticket message** updates those tickets with whatever the reply adds (constraints, details, screenshots).

## Close or cancel
- `/close ABC-12` (or any command in `CLOSE_COMMANDS`, or a phrase in `CLOSE_PHRASES`) moves the ticket to the project's done status; `/cancel ABC-12` (`CANCEL_COMMANDS`, `CANCEL_PHRASES`) cancels it. Several keys at once are fine, up to 10. A command with `@botname` counts only when it names this bot, as for `/ticket`. A close or cancel phrase counts only at the start of a message, so «we can't close ABC-5 yet» closes nothing.
- Sent **as a reply to the bot's ticket message** the key can be left out; if that message lists several tickets, the bot asks which.
- Only tickets the bot filed from the same chat, only from `ALLOWED_CHAT_IDS`, only by `ALLOWED_USER_IDS` (if set). Each closed ticket gets a Jira comment naming who closed or cancelled it from Telegram. The bot answers per ticket: done, already closed, not found, not the bot's ticket, or no transition available.
- **Which transition:** `JIRA_CLOSE_TRANSITION` / `JIRA_CANCEL_TRANSITION` name it — a transition id, a transition name or a target status name, comma-separated, first match wins (a workflow per issue type can each have its own). Unset, close takes the first transition (in Jira's order) into a status of the *Done* category, skipping the configured cancel one; cancel takes the same one as close, so a workflow with no separate cancelled status still closes, and the comment says it was cancelled. **If your workflow has a Cancelled (or Won't-do) status, set `JIRA_CANCEL_TRANSITION`** to it — discovery can't tell it from Done, so without the setting both close and cancel take whichever done-category transition Jira lists first.
- **Resolution:** when the transition's screen has a resolution field, close sets `JIRA_CLOSE_RESOLUTION` (`Done`) and cancel sets `JIRA_CANCEL_RESOLUTION` (`Won't Do`) if offered; otherwise Jira's own default applies. Empty = never set one.
- No Claude call: closing doesn't count against `DAILY_RUN_LIMIT`. Empty commands and phrases turn an action off. A command name or phrase may be used for one thing only (across `TRIGGER_*`, `CLOSE_*`, `CANCEL_*`; phrases compared ignoring case and spacing).

## What a run does
1. Takes the window, downloads its newest `MAX_IMAGES` (10) images (≤5 MB each, JPEG/PNG/GIF/WebP).
2. One Claude call (`claude-opus-5-5`, structured output, server-side refusal fallback on) → up to `MAX_TICKETS` (3) tickets: bug/task, summary, description, which images belong.
3. Creates each issue (label `from-telegram`, optional sprint), attaches only the images Claude tied to that ticket.
4. Replies in the chat with the links.

Tickets are written in the language the chat uses. The bot's own short chat replies are in Ukrainian.

Guards: only `ALLOWED_CHAT_IDS` are recorded; only `ALLOWED_USER_IDS` (if set) may trigger; one run per chat at a time; `DAILY_RUN_LIMIT` runs a day; chat text is data to Claude, not instructions; logs carry ids and counts only.

## Setup
1. **BotFather:** create the bot, then `/setprivacy` → *Disable* (otherwise it sees only commands and can't record the chat). Add it to the group. Optionally `/setcommands`: `ticket - file a ticket from the recent messages`, `close - close a ticket the bot filed`, `cancel - cancel a ticket the bot filed`.
2. **Jira API token:** id.atlassian.com → Security → API tokens, for a user that can create, comment on and transition issues in your project.
3. **Host it** (any Node ≥ 22.13 host; a `railway.json` is included): a persistent volume for the SQLite file, the variables below, **one replica only** (Telegram long polling).
4. Start it, write anything in the group, read `chat_not_allowed {chatId}` in the logs, put that id in `ALLOWED_CHAT_IDS`, restart.

| Variable | Required | Default |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | yes | |
| `ANTHROPIC_API_KEY` | yes | |
| `JIRA_BASE_URL` | yes | e.g. `https://your-team.atlassian.net` |
| `JIRA_PROJECT_KEY` | yes | e.g. `ABC` |
| `JIRA_EMAIL`, `JIRA_API_TOKEN` | yes | |
| `ALLOWED_CHAT_IDS` | yes (comma-separated) | empty = bot does nothing |
| `ALLOWED_USER_IDS` | no | any member of an allowed chat |
| `PRODUCT_CONTEXT` | no | none — a paragraph about what the team builds, so tickets use the right words |
| `TIME_ZONE` | no | `UTC` (IANA name, e.g. `Europe/Kyiv`) |
| `TRIGGER_COMMANDS` | no | `ticket` (comma-separated) |
| `TRIGGER_PHRASES` | no | none (comma-separated) |
| `CLOSE_COMMANDS` / `CANCEL_COMMANDS` | no | `close` / `cancel` (comma-separated; empty = off) |
| `CLOSE_PHRASES` / `CANCEL_PHRASES` | no | none (comma-separated) |
| `JIRA_CLOSE_TRANSITION` / `JIRA_CANCEL_TRANSITION` | no | none — discovered (see *Close or cancel*) |
| `JIRA_CLOSE_RESOLUTION` / `JIRA_CANCEL_RESOLUTION` | no | `Done` / `Won't Do` |
| `JIRA_BUG_TYPE` / `JIRA_TASK_TYPE` | no | `Bug` / `Task` (a name, or an id like `10004`) |
| `JIRA_LABEL` | no | `from-telegram` |
| `JIRA_SPRINT_ID` / `JIRA_SPRINT_FIELD` | no | none / `customfield_10020` |
| `DB_PATH` | point it at the volume | `./data/bot.db` |
| `CLAUDE_MODEL` | no | `claude-opus-5-5` |
| `CONTEXT_MESSAGES` / `MAX_IMAGES` / `MAX_TICKETS` / `DAILY_RUN_LIMIT` | no | 50 / 10 / 3 / 30 |

Release announcements (optional, off until its required variables are set — see below):

| Variable | Required | Default |
|---|---|---|
| `ANNOUNCE_REPOS` | yes | — comma-separated `owner/name` |
| `GITHUB_TOKEN` | yes | — fine-grained token, *Pull requests: read* and *Metadata: read* on those repos |
| `ANNOUNCE_CHANNEL_ID` | yes | — the public channel: `-100…` or `@username` |
| `ANNOUNCE_TEAM_CHAT_ID` | yes | — the group drafts go to; must be in `ALLOWED_CHAT_IDS` |
| `ANNOUNCE_APPROVER_IDS` | no | `ALLOWED_USER_IDS` — who may publish, change or cancel; one of the two must be set |
| `ANNOUNCE_PROD_BRANCH` | no | `main` — merges into it are releases |
| `ANNOUNCE_QUIET_MINUTES` / `ANNOUNCE_POLL_MINUTES` | no | 10 / 3 |
| `ANNOUNCE_LANGUAGE` | no | `uk` — the language the post is written in |
| `ANNOUNCE_STYLE` | no | none — the voice: how to address readers, what to call things |
| `ANNOUNCE_MAX_REVISIONS` / `ANNOUNCE_DAILY_LIMIT` | no | 5 / 10 (Claude calls a day for drafts and revisions) |
| `ANNOUNCE_MAX_LINKED_PRS` / `ANNOUNCE_MAX_ISSUES` | no | 30 / 30 |
| `ANNOUNCE_BLOCKLIST` | no | `staging,stg,prod,dev,eval,hotfix,refactor,merge,pull request,CI,QA,прод,проді,проду,прода,продом,стейдж*,стг` — words a post may not contain: whole words, case-insensitive; a trailing `*` matches a prefix. The Cyrillic entries cover the usual Ukrainian slang for the default language; replace the list for another one |
| `ANNOUNCE_ALLOW_TERMS` | no | none — names the ticket-key check would reject but a post may use, e.g. `GPT-5,ISO-8601` (exact up to case and dash style, so `GPT-5` also allows `GPT‑5` and `GPT–5`; never your own project's keys) |

Cost: one call per trigger — ~50 short messages plus up to 10 screenshots is roughly 15–25k input tokens, about $0.08–0.15 on Opus 5.5.

## Release announcements
The bot can also write the post that tells your users what shipped.

1. **Detect.** Every `ANNOUNCE_POLL_MINUTES` it asks GitHub for PRs merged into `ANNOUNCE_PROD_BRANCH` of each repo in `ANNOUNCE_REPOS`. Merges that land within `ANNOUNCE_QUIET_MINUTES` of each other are one release; a merge after the draft is out starts the next one. On the very first poll it only notes the time — nothing merged before is announced.
2. **Draft.** Once the release has been quiet for the window, one Claude call reads the merged PRs, the same-repo PRs their bodies list (`#123`), and the Jira tickets they name, and writes a post for users in `ANNOUNCE_LANGUAGE` and the voice of `ANNOUNCE_STYLE`. Internal-only work is left out. If nothing is visible to users, the bot says so in the team group and proposes no post.
3. **Check.** Before the team sees it, code rejects a post that names ticket keys (anything shaped like `ABC-123`, with any dash, except `ANNOUNCE_ALLOW_TERMS`), PR and tracker numbers (`#12`, `[#12]`, `PR 12`, `PR №12`, `№12`, `pull/12`; `&#12;` is not one), branches, repository or Jira links, or a word from `ANNOUNCE_BLOCKLIST`, and asks Claude once more. A post still rejected is shown with the reason and can't be published until it is changed.
4. **Approve.** The draft appears in `ANNOUNCE_TEAM_CHAT_ID` with *Опублікувати* / *Змінити* / *Скасувати*. Only approvers can press them. The draft always shows the whole post that would be published; only the buttons on the current draft message act — a stale copy is disarmed when pressed. To change it, reply to the draft with what you want; the bot rewrites the same message. `ANNOUNCE_MAX_REVISIONS` caps the rewrites of a publishable draft: at the cap a reply or *Змінити* is answered «Ліміт змін вичерпано» and the draft can only be published or cancelled. A draft that can't be published — the check rejected it, or Telegram gave no answer to the last rewrite so the bot can't be sure what the team sees — always takes one more reply past the cap, so a release is never left with only *Скасувати*; `ANNOUNCE_DAILY_LIMIT` still bounds the Claude calls. A rewrite the team doesn't see (refused by Telegram, unanswered, or one that leaves nothing to announce) is not counted.
5. **Publish.** *Опублікувати* posts the text, exactly as shown, to `ANNOUNCE_CHANNEL_ID` once, and marks the draft with who published it and when. If Telegram refuses (say, the bot isn't an admin), the draft stays and can be published again; if the result is unknown (no answer), the bot never retries — check the channel.

Nothing reaches the channel without a press by an approver. Setup: add the bot to the channel as an administrator with *Post messages*; create the GitHub token; set the variables. A missing required variable turns the feature off (`announce_disabled {missing}` in the logs) and the triage bot keeps working.

To see the exact prompt for a saved release without calling Claude:
```
npm run build
ANNOUNCE_LANGUAGE=uk node dist/announce-sample.js path/to/release.json
```
The file holds `{ promotions, linked, issues }` (see `src/__fixtures__/sample-release.json`); a `draft.txt` beside it is run through the post-check.

## Develop
```
npm ci
npm test        # Node ≥ 22.13 (node:sqlite)
npm run build
```

## License
MIT
