import { isCommand, startsWithPhrase, type Triggers } from './context.js';
import { JiraError, type Transition } from './jira.js';
import { errorName, escapeHtml } from './run.js';
import type { StoredMessage } from './store.js';

/** Closing or cancelling, from the chat, a ticket the bot filed. */
export type CloseAction = 'close' | 'cancel';

/** What asks for each action: commands (`/close`) and plain-text phrases, as for the triage trigger. */
export interface Closing {
  close: Triggers;
  cancel: Triggers;
}

const asks = (text: string, t: Triggers, botUsername: string | undefined): boolean =>
  isCommand(text, t.commands, botUsername) || startsWithPhrase(text, t.phrases);

/**
 * The action a message asks for, or null: one of its commands (`/close@x`
 * only when x is this bot) or one of its phrases, opening the message. A
 * mention of the bot alone asks for nothing. Cancel is checked first, so a
 * cancel phrase that starts with a close phrase still cancels.
 */
export function closeAction(text: string, closing: Closing, botUsername?: string): CloseAction | null {
  if (asks(text, closing.cancel, botUsername)) return 'cancel';
  if (asks(text, closing.close, botUsername)) return 'close';
  return null;
}

/** At most this many tickets per message; a longer list is refused before any Jira call. */
export const MAX_CLOSE_KEYS = 10;

/** The project's ticket keys a message names, upper-cased, once each, in order. */
export function keysIn(text: string, projectKey: string): string[] {
  const escaped = projectKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<![\\w-])${escaped}-\\d+(?!\\w)`, 'gi');
  return [...new Set([...text.matchAll(pattern)].map((m) => m[0].toUpperCase()))];
}

/** How the chat is told to use an action: its first command, else its first phrase. */
export function actionHint(t: Triggers): string {
  return t.commands[0] !== undefined ? `/${t.commands[0]}` : (t.phrases[0] ?? '');
}

export interface CloseSettings {
  projectKey: string;
  /** Transition ids, transition names or target status names; first match wins. [] = discover. */
  closeTransition: string[];
  cancelTransition: string[];
  /** Resolution names set when the transition's screen offers them; '' = none. */
  closeResolution: string;
  cancelResolution: string;
}

export interface CloseDeps {
  store: { isFiled(chatId: number, key: string): boolean };
  jira: {
    statusCategory(key: string): Promise<string>;
    transitions(key: string): Promise<Transition[]>;
    transition(key: string, transitionId: string, resolutionId?: string): Promise<void>;
    addComment(key: string, text: string): Promise<void>;
    issueUrl(key: string): string;
  };
  log(event: string, fields: Record<string, unknown>): void;
}

export interface CloseRequest {
  chatId: number;
  /** The message that asked. */
  messageId: number;
  action: CloseAction;
  /** Keys the message names. */
  typed: string[];
  /** Keys the replied-to bot message lists; [] when it is not a reply to one. */
  listed: string[];
  /** Who asked, as the chat shows them; written into the Jira comment. */
  by: string;
  /** `/close` or the phrase, for the «name the ticket» answer. */
  hint: string;
}

export interface CloseResult {
  /** HTML parse mode; every interpolated value is escaped. */
  html: string;
  /** The same as plain text — what the bot records of its own message. */
  plain: string;
}

type Outcome = 'done' | 'already' | 'not_found' | 'not_ours' | 'no_transition' | 'failed';

const findConfigured = (ts: Transition[], wanted: string[]): Transition | undefined => {
  for (const w of wanted) {
    const lw = w.toLowerCase();
    const t = ts.find((x) => x.id === w || x.name.toLowerCase() === lw || x.toName.toLowerCase() === lw);
    if (t !== undefined) return t;
  }
  return undefined;
};

/**
 * The transition an action takes. A configured one is used as configured, or
 * not at all. Unset, close takes the first transition into a status of the
 * «done» category (other than a configured cancel one), and cancel takes the
 * same one as close — the comment then says it was cancelled.
 */
export function pickTransition(ts: Transition[], action: CloseAction, s: CloseSettings): Transition | undefined {
  if (action === 'cancel' && s.cancelTransition.length > 0) return findConfigured(ts, s.cancelTransition);
  if (s.closeTransition.length > 0) return findConfigured(ts, s.closeTransition);
  const cancel = s.cancelTransition.length > 0 ? findConfigured(ts, s.cancelTransition) : undefined;
  return ts.find((t) => t.toCategory === 'done' && t !== cancel);
}

/** The resolution to set, when the transition's screen offers the configured one. */
export function pickResolution(t: Transition, action: CloseAction, s: CloseSettings): string | undefined {
  // '' matches no resolution, so none is set.
  const name = (action === 'close' ? s.closeResolution : s.cancelResolution).toLowerCase();
  return t.resolutions.find((r) => r.name.toLowerCase() === name)?.id;
}

export const CLOSE_TEXT = {
  comment: { close: 'Закрито з Telegram', cancel: 'Скасовано з Telegram' },
  done: { close: 'закрито.', cancel: 'скасовано.' },
  commentFailed: ' (коментар у Jira не додався)',
  already: 'уже закрито.',
  notFound: 'не знайдено в Jira.',
  notOurs: 'цей тікет створено не ботом у цьому чаті — змініть його в Jira.',
  noTransition: {
    close: 'у Jira немає переходу, щоб закрити цей тікет.',
    cancel: 'у Jira немає переходу, щоб скасувати цей тікет.',
  },
  failed: 'не вийшло — подивіться логи бота.',
  nameIt: (hint: string, example: string) =>
    `Вкажіть тікет: «${hint} ${example}», або надішліть «${hint}» у відповідь на повідомлення бота з тікетом.`,
  tooMany: (max: number) => `Забагато тікетів в одному повідомленні — не більше ${String(max)}.`,
  several: (hint: string, keys: string[]) => `У цьому повідомленні кілька тікетів — вкажіть які: «${hint} ${keys.join(' ')}».`,
} as const;

/**
 * Closes or cancels the tickets a message names — or, as a bare reply to the
 * bot's ticket message, the one ticket it lists. Only tickets the bot filed
 * from this chat; each gets a comment saying who did it from Telegram.
 */
export async function runClose(deps: CloseDeps, s: CloseSettings, req: CloseRequest): Promise<CloseResult> {
  const keys = req.typed.length > 0 ? req.typed : req.listed;
  if (keys.length === 0) {
    const text = CLOSE_TEXT.nameIt(req.hint, `${s.projectKey}-123`);
    return { html: escapeHtml(text), plain: text };
  }
  if (keys.length > MAX_CLOSE_KEYS) {
    const text = CLOSE_TEXT.tooMany(MAX_CLOSE_KEYS);
    return { html: escapeHtml(text), plain: text };
  }
  if (req.typed.length === 0 && keys.length > 1) {
    const text = CLOSE_TEXT.several(req.hint, keys);
    return { html: escapeHtml(text), plain: text };
  }

  const html: string[] = [];
  const plain: string[] = [];
  for (const key of keys) {
    const { outcome, commentOk } = await closeOne(deps, s, req, key);
    const line =
      outcome === 'done'
        ? CLOSE_TEXT.done[req.action] + (commentOk ? '' : CLOSE_TEXT.commentFailed)
        : outcome === 'already'
          ? CLOSE_TEXT.already
          : outcome === 'not_found'
            ? CLOSE_TEXT.notFound
            : outcome === 'not_ours'
              ? CLOSE_TEXT.notOurs
              : outcome === 'no_transition'
                ? CLOSE_TEXT.noTransition[req.action]
                : CLOSE_TEXT.failed;
    const linked = outcome === 'not_found' || outcome === 'not_ours' ? escapeHtml(key) : `<a href="${escapeHtml(deps.jira.issueUrl(key))}">${escapeHtml(key)}</a>`;
    html.push(`${linked}: ${escapeHtml(line)}`);
    plain.push(`${key}: ${line}`);
  }
  return { html: html.join('\n'), plain: plain.join('\n') };
}

async function closeOne(
  deps: CloseDeps,
  s: CloseSettings,
  req: CloseRequest,
  key: string,
): Promise<{ outcome: Outcome; commentOk: boolean }> {
  const fields = { chatId: req.chatId, messageId: req.messageId, key, action: req.action };
  // The replied-to bot message vouches for what it lists (also messages recorded before the `filed` table).
  if (!req.listed.includes(key) && !deps.store.isFiled(req.chatId, key)) {
    deps.log('close_refused', { ...fields, reason: 'not_ours' });
    return { outcome: 'not_ours', commentOk: true };
  }
  try {
    if ((await deps.jira.statusCategory(key)) === 'done') {
      deps.log('close_refused', { ...fields, reason: 'already_done' });
      return { outcome: 'already', commentOk: true };
    }
    const t = pickTransition(await deps.jira.transitions(key), req.action, s);
    if (t === undefined) {
      deps.log('close_refused', { ...fields, reason: 'no_transition' });
      return { outcome: 'no_transition', commentOk: true };
    }
    const resolution = pickResolution(t, req.action, s);
    await deps.jira.transition(key, t.id, resolution);
    deps.log('ticket_closed', { ...fields, transitionId: t.id, resolution: resolution !== undefined });
  } catch (err) {
    if (err instanceof JiraError && err.status === 404) {
      deps.log('close_refused', { ...fields, reason: 'not_found' });
      return { outcome: 'not_found', commentOk: true };
    }
    deps.log('close_failed', { ...fields, error: errorName(err) });
    return { outcome: 'failed', commentOk: true };
  }
  try {
    await deps.jira.addComment(key, `${CLOSE_TEXT.comment[req.action]}: ${req.by}.`);
    return { outcome: 'done', commentOk: true };
  } catch (err) {
    deps.log('comment_failed', { ...fields, error: errorName(err) });
    return { outcome: 'done', commentOk: false };
  }
}

/** The route's part of a close: what the message asks and which tickets it names or replies to. */
export interface CloseRoute {
  action: CloseAction;
  typed: string[];
  listed: string[];
}

export interface HandleCloseDeps extends CloseDeps {
  store: CloseDeps['store'] & { save(m: StoredMessage): void };
  /** Sends the answer in the chat; resolves to the message Telegram created. */
  reply(
    text: string,
    other: {
      parse_mode: 'HTML';
      reply_parameters: { message_id: number };
      link_preview_options: { is_disabled: true };
    },
  ): Promise<{ message_id: number; date: number }>;
}

/**
 * Runs a close, answers the asking message, and records the answer like
 * every bot message: Telegram never delivers a bot its own messages, so the
 * next run's transcript would otherwise not know the ticket was closed.
 */
export async function handleClose(
  deps: HandleCloseDeps,
  settings: CloseSettings,
  closing: Closing,
  msg: { chatId: number; messageId: number; by: string },
  me: { id: number; first_name: string },
  route: CloseRoute,
): Promise<void> {
  const { chatId, messageId } = msg;
  deps.log('close_started', {
    chatId,
    triggerId: messageId,
    action: route.action,
    keys: route.typed.length > 0 ? route.typed.length : route.listed.length,
  });
  try {
    const result = await runClose(deps, settings, {
      chatId,
      messageId,
      action: route.action,
      typed: route.typed,
      listed: route.listed,
      by: msg.by,
      hint: actionHint(closing[route.action]),
    });
    const sent = await deps.reply(result.html, {
      parse_mode: 'HTML',
      reply_parameters: { message_id: messageId },
      link_preview_options: { is_disabled: true },
    });
    deps.store.save({
      chatId,
      messageId: sent.message_id,
      userId: me.id,
      author: `${me.first_name} (bot)`,
      date: sent.date,
      text: result.plain,
      replyTo: messageId,
      imageFileId: null,
    });
  } catch (err) {
    deps.log('close_run_failed', { chatId, triggerId: messageId, action: route.action, error: errorName(err) });
  }
}
