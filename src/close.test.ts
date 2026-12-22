import { describe, expect, it, vi } from 'vitest';
import { routeMessage, type RouteInput } from './announce.js';
import {
  actionHint,
  closeAction,
  keysIn,
  pickResolution,
  pickTransition,
  runClose,
  type CloseDeps,
  type CloseRequest,
  type CloseSettings,
  type Closing,
} from './close.js';
import { loadConfig } from './config.js';
import { Jira, JiraError, toAdf, type Transition } from './jira.js';
import { Store } from './store.js';

const CHAT = -1001;
const BOT = 99;

const CLOSING: Closing = {
  close: { commands: ['close'], phrases: ['закрий тікет'] },
  cancel: { commands: ['cancel'], phrases: ['закрий тікет без виконання'] },
};

const SETTINGS: CloseSettings = {
  projectKey: 'ABC',
  closeTransition: [],
  cancelTransition: [],
  closeResolution: 'Done',
  cancelResolution: "Won't Do",
};

const tr = (id: string, name: string, toName: string, toCategory: string, resolutions: string[] = []): Transition => ({
  id,
  name,
  toName,
  toCategory,
  resolutions: resolutions.map((r, i) => ({ id: String(10_000 + i), name: r })),
});

const START = tr('11', 'Start', 'In Progress', 'indeterminate');
const DONE = tr('31', 'Finish', 'Done', 'done', ['Done', "Won't Do", 'Duplicate']);
const DROP = tr('41', 'Drop', 'Cancelled', 'done');

describe('which action a message asks for', () => {
  it.each([
    ['/close', 'close'],
    ['/close@team_bot ABC-5', 'close'],
    ['/CANCEL ABC-5', 'cancel'],
    ['ну все, закрий тікет', 'close'],
    ['закрий тікет без виконання', 'cancel'],
    ['/closed', null],
    ['send /close later', null],
    ['/ticket', null],
  ])('%s → %s', (text, expected) => expect(closeAction(text, CLOSING)).toBe(expected));

  it('an action with no commands and no phrases is off', () => {
    const off: Closing = { close: { commands: [], phrases: [] }, cancel: { commands: [], phrases: [] } };
    expect(closeAction('/close', off)).toBeNull();
    expect(closeAction('/cancel ABC-1', off)).toBeNull();
  });

  it('reads the project keys a message names, once each, upper-cased', () => {
    expect(keysIn('/close abc-5 ABC-6, ABC-5', 'ABC')).toEqual(['ABC-5', 'ABC-6']);
    expect(keysIn('/close XABC-5 ABC-5x OTHER-7', 'ABC')).toEqual([]);
    expect(keysIn('/close', 'ABC')).toEqual([]);
  });

  it('hints with the first command, else the first phrase', () => {
    expect(actionHint({ commands: ['close', 'done'], phrases: ['x'] })).toBe('/close');
    expect(actionHint({ commands: [], phrases: ['закрий тікет'] })).toBe('закрий тікет');
  });
});

describe('routing a close or cancel', () => {
  const seed = () => {
    const store = new Store(':memory:');
    store.saveFiled(CHAT, 41, ['ABC-5']);
    return store;
  };
  const route = (over: Partial<RouteInput>) =>
    routeMessage({
      store: seed(),
      announcing: false,
      chatId: CHAT,
      text: '/close',
      repliedTo: { messageId: 41, fromId: BOT },
      me: { id: BOT, username: 'team_bot' },
      triggers: { commands: ['ticket'], phrases: [] },
      closing: CLOSING,
      projectKey: 'ABC',
      userAllowed: true,
      ...over,
    });

  it('a bare command as a reply to the ticket message closes what it lists — never an update', () => {
    expect(route({})).toEqual({ kind: 'close', action: 'close', typed: [], listed: ['ABC-5'] });
    expect(route({ text: '/cancel' })).toEqual({ kind: 'close', action: 'cancel', typed: [], listed: ['ABC-5'] });
  });

  it('a command with a key works anywhere', () => {
    expect(route({ repliedTo: undefined, text: '/close ABC-9' })).toEqual({
      kind: 'close',
      action: 'close',
      typed: ['ABC-9'],
      listed: [],
    });
  });

  it('a user who may not trigger may not close', () => {
    expect(route({ userAllowed: false }).kind).toBe('none');
  });

  it('other replies still update, triggers still file', () => {
    expect(route({ text: 'тільки на вебі' }).kind).toBe('update');
    expect(route({ repliedTo: undefined, text: '/ticket' }).kind).toBe('triage');
  });
});

describe('picking the transition', () => {
  it('close takes the first transition into a done status', () => {
    expect(pickTransition([START, DONE, DROP], 'close', SETTINGS)).toBe(DONE);
    expect(pickTransition([START], 'close', SETTINGS)).toBeUndefined();
  });

  it('a configured close transition is found by id, name or target status — or not at all', () => {
    expect(pickTransition([START, DONE, DROP], 'close', { ...SETTINGS, closeTransition: ['41'] })).toBe(DROP);
    expect(pickTransition([START, DONE, DROP], 'close', { ...SETTINGS, closeTransition: ['finish'] })).toBe(DONE);
    expect(pickTransition([START, DONE, DROP], 'close', { ...SETTINGS, closeTransition: ['nope', 'CANCELLED'] })).toBe(DROP);
    expect(pickTransition([START, DONE], 'close', { ...SETTINGS, closeTransition: ['Closed'] })).toBeUndefined();
  });

  it('cancel takes the configured cancel transition, which close then skips', () => {
    const s = { ...SETTINGS, cancelTransition: ['Cancelled'] };
    expect(pickTransition([START, DROP, DONE], 'cancel', s)).toBe(DROP);
    expect(pickTransition([START, DROP, DONE], 'close', s)).toBe(DONE);
    expect(pickTransition([START, DONE], 'cancel', s)).toBeUndefined();
  });

  it('cancel without a cancel transition takes the close one', () => {
    expect(pickTransition([START, DONE], 'cancel', SETTINGS)).toBe(DONE);
  });

  it('sets the configured resolution only when the screen offers it', () => {
    expect(pickResolution(DONE, 'cancel', SETTINGS)).toBe('10001');
    expect(pickResolution(DONE, 'close', SETTINGS)).toBe('10000');
    expect(pickResolution(DONE, 'cancel', { ...SETTINGS, cancelResolution: "won't do" })).toBe('10001');
    expect(pickResolution(DROP, 'cancel', SETTINGS)).toBeUndefined();
    expect(pickResolution(DONE, 'cancel', { ...SETTINGS, cancelResolution: '' })).toBeUndefined();
  });
});

describe('closing from the chat', () => {
  const deps = (over: Partial<CloseDeps['jira']> = {}) => {
    const store = new Store(':memory:');
    store.saveFiled(CHAT, 41, ['ABC-5']);
    store.saveFiled(CHAT, 42, ['ABC-6', 'ABC-7']);
    store.saveFiled(-2002, 50, ['ABC-8']);
    const d: CloseDeps = {
      store,
      jira: {
        statusCategory: vi.fn(async () => 'indeterminate'),
        transitions: vi.fn(async () => [START, DONE]),
        transition: vi.fn(async () => undefined),
        addComment: vi.fn(async () => undefined),
        issueUrl: (k: string) => `https://j/browse/${k}`,
        ...over,
      },
      log: vi.fn(),
    };
    return d;
  };
  const req = (over: Partial<CloseRequest> = {}): CloseRequest => ({
    chatId: CHAT,
    messageId: 60,
    action: 'close',
    typed: [],
    listed: ['ABC-5'],
    by: 'Денис',
    hint: '/close',
    ...over,
  });
  const events = (d: CloseDeps) => (d.log as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);

  it('closes the one ticket a replied-to message lists, with a comment naming who', async () => {
    const d = deps();
    const result = await runClose(d, SETTINGS, req());
    expect(d.jira.transition).toHaveBeenCalledWith('ABC-5', '31', '10000');
    expect(d.jira.addComment).toHaveBeenCalledWith('ABC-5', 'Закрито з Telegram: Денис.');
    expect(result).toEqual({
      html: '<a href="https://j/browse/ABC-5">ABC-5</a>: закрито.',
      plain: 'ABC-5: закрито.',
    });
    expect(events(d)).toEqual(['ticket_closed']);
  });

  it('cancels with the won\'t-do resolution and says so', async () => {
    const d = deps();
    const result = await runClose(d, SETTINGS, req({ action: 'cancel', by: 'Олена' }));
    expect(d.jira.transition).toHaveBeenCalledWith('ABC-5', '31', '10001');
    expect(d.jira.addComment).toHaveBeenCalledWith('ABC-5', 'Скасовано з Telegram: Олена.');
    expect(result.plain).toBe('ABC-5: скасовано.');
  });

  it('cancels through a configured cancel transition', async () => {
    const d = deps({ transitions: vi.fn(async () => [START, DONE, DROP]) });
    await runClose(d, { ...SETTINGS, cancelTransition: ['Cancelled'] }, req({ action: 'cancel' }));
    expect(d.jira.transition).toHaveBeenCalledWith('ABC-5', '41', undefined);
  });

  it('closes keys the message names, if the bot filed them from this chat', async () => {
    const d = deps();
    const result = await runClose(d, SETTINGS, req({ typed: ['ABC-6', 'ABC-8', 'ABC-100'], listed: [] }));
    expect((d.jira.transition as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])).toEqual(['ABC-6']);
    expect(result.plain).toBe(
      [
        'ABC-6: закрито.',
        'ABC-8: цей тікет створено не ботом у цьому чаті — змініть його в Jira.',
        'ABC-100: цей тікет створено не ботом у цьому чаті — змініть його в Jira.',
      ].join('\n'),
    );
    expect(result.html.split('\n')[1]).toBe('ABC-8: цей тікет створено не ботом у цьому чаті — змініть його в Jira.');
    expect(d.jira.statusCategory).toHaveBeenCalledTimes(1);
  });

  it('a key the replied-to bot message lists counts as the bot\'s even when the table lacks it', async () => {
    const d = deps();
    const result = await runClose(d, SETTINGS, req({ listed: ['ABC-77'] }));
    expect(result.plain).toBe('ABC-77: закрито.');
  });

  it('asks which ticket when the replied-to message lists several', async () => {
    const d = deps();
    const result = await runClose(d, SETTINGS, req({ listed: ['ABC-6', 'ABC-7'] }));
    expect(result.plain).toBe('У цьому повідомленні кілька тікетів — вкажіть які: «/close ABC-6 ABC-7».');
    expect(d.jira.transition).not.toHaveBeenCalled();
  });

  it('asks for a key when there is none', async () => {
    const d = deps();
    const result = await runClose(d, SETTINGS, req({ listed: [] }));
    expect(result.plain).toBe(
      'Вкажіть тікет: «/close ABC-123», або надішліть «/close» у відповідь на повідомлення бота з тікетом.',
    );
    expect(result.html).toBe(
      'Вкажіть тікет: «/close ABC-123», або надішліть «/close» у відповідь на повідомлення бота з тікетом.',
    );
    expect(d.jira.statusCategory).not.toHaveBeenCalled();
  });

  it('a ticket gone from Jira is not found', async () => {
    const d = deps({ statusCategory: vi.fn(async () => Promise.reject(new JiraError(404, 'get status failed: 404'))) });
    const result = await runClose(d, SETTINGS, req());
    expect(result.html).toBe('ABC-5: не знайдено в Jira.');
    expect(d.log).toHaveBeenCalledWith('close_refused', expect.objectContaining({ key: 'ABC-5', reason: 'not_found' }));
  });

  it('a ticket already done is left alone', async () => {
    const d = deps({ statusCategory: vi.fn(async () => 'done') });
    const result = await runClose(d, SETTINGS, req());
    expect(result.plain).toBe('ABC-5: уже закрито.');
    expect(d.jira.transitions).not.toHaveBeenCalled();
    expect(d.jira.transition).not.toHaveBeenCalled();
  });

  it('says so when the workflow offers no way to close or cancel', async () => {
    const d = deps({ transitions: vi.fn(async () => [START]) });
    expect((await runClose(d, SETTINGS, req())).plain).toBe('ABC-5: у Jira немає переходу, щоб закрити цей тікет.');
    expect((await runClose(d, SETTINGS, req({ action: 'cancel' }))).plain).toBe(
      'ABC-5: у Jira немає переходу, щоб скасувати цей тікет.',
    );
    expect(d.jira.addComment).not.toHaveBeenCalled();
    expect(d.log).toHaveBeenCalledWith('close_refused', expect.objectContaining({ reason: 'no_transition' }));
  });

  it('a failed transition is logged, adds no comment and points at the logs', async () => {
    const d = deps({ transition: vi.fn(async () => Promise.reject(new JiraError(400, 'transition failed: 400'))) });
    const result = await runClose(d, SETTINGS, req());
    expect(result.plain).toBe('ABC-5: не вийшло — подивіться логи бота.');
    expect(d.jira.addComment).not.toHaveBeenCalled();
    expect(d.log).toHaveBeenCalledWith('close_failed', expect.objectContaining({ key: 'ABC-5', error: 'Error:400' }));
  });

  it('a closed ticket whose comment fails is still closed, and the chat is told', async () => {
    const d = deps({ addComment: vi.fn(async () => Promise.reject(new JiraError(500, 'comment failed: 500'))) });
    const result = await runClose(d, SETTINGS, req());
    expect(result.plain).toBe('ABC-5: закрито. (коментар у Jira не додався)');
    expect(events(d)).toEqual(['ticket_closed', 'comment_failed']);
  });

  it('escapes HTML and logs ids, never names', async () => {
    const d = deps();
    const result = await runClose(d, SETTINGS, req({ by: '<секрет>' }));
    expect(result.html).not.toContain('<секрет>');
    expect(JSON.stringify((d.log as ReturnType<typeof vi.fn>).mock.calls)).not.toContain('секрет');
  });
});

describe('Jira transitions over REST', () => {
  const jira = (fetchFn: unknown) =>
    new Jira(
      { baseUrl: 'https://x', email: 'e', apiToken: 't', projectKey: 'ABC', bugType: '1', taskType: '2', label: 'l', sprintField: 'f' },
      fetchFn as typeof fetch,
    );

  it('reads the status category', async () => {
    const fetchFn = vi.fn(async () =>
      new Response(JSON.stringify({ fields: { status: { statusCategory: { key: 'done' } } } }), { status: 200 }),
    );
    expect(await jira(fetchFn).statusCategory('ABC-1')).toBe('done');
    expect((fetchFn.mock.calls[0] as unknown as [string])[0]).toBe('https://x/rest/api/3/issue/ABC-1?fields=status');
  });

  it('a missing issue throws its status', async () => {
    const fetchFn = vi.fn(async () => new Response('{}', { status: 404 }));
    await expect(jira(fetchFn).statusCategory('ABC-1')).rejects.toMatchObject({ status: 404 });
  });

  it('lists transitions with their target category and resolution values', async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            transitions: [
              { id: '11', name: 'Start', to: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } },
              {
                id: '31',
                name: 'Finish',
                to: { name: 'Done', statusCategory: { key: 'done' } },
                fields: { resolution: { allowedValues: [{ id: '1', name: 'Done' }, { id: '2', name: "Won't Do" }] } },
              },
              { name: 'no id' },
            ],
          }),
          { status: 200 },
        ),
    );
    expect(await jira(fetchFn).transitions('ABC-1')).toEqual([
      { id: '11', name: 'Start', toName: 'In Progress', toCategory: 'indeterminate', resolutions: [] },
      {
        id: '31',
        name: 'Finish',
        toName: 'Done',
        toCategory: 'done',
        resolutions: [
          { id: '1', name: 'Done' },
          { id: '2', name: "Won't Do" },
        ],
      },
    ]);
    expect((fetchFn.mock.calls[0] as unknown as [string])[0]).toBe(
      'https://x/rest/api/3/issue/ABC-1/transitions?expand=transitions.fields',
    );
  });

  it('transitions with and without a resolution, and comments in ADF', async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 204 }));
    const j = jira(fetchFn);
    await j.transition('ABC-1', '31', '2');
    await j.transition('ABC-1', '41');
    await j.addComment('ABC-1', 'Закрито з Telegram: Денис.');
    const calls = fetchFn.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0]![0]).toBe('https://x/rest/api/3/issue/ABC-1/transitions');
    expect(calls[0]![1].method).toBe('POST');
    expect(JSON.parse(calls[0]![1].body as string)).toEqual({ transition: { id: '31' }, fields: { resolution: { id: '2' } } });
    expect(JSON.parse(calls[1]![1].body as string)).toEqual({ transition: { id: '41' } });
    expect(calls[2]![0]).toBe('https://x/rest/api/3/issue/ABC-1/comment');
    expect(JSON.parse(calls[2]![1].body as string)).toEqual({ body: toAdf('Закрито з Telegram: Денис.') });
  });

  it('a refused transition or comment throws', async () => {
    const fetchFn = vi.fn(async () => new Response('{}', { status: 400 }));
    await expect(jira(fetchFn).transition('ABC-1', '31')).rejects.toThrow('transition failed: 400');
    await expect(jira(fetchFn).addComment('ABC-1', 'x')).rejects.toThrow('comment failed: 400');
    await expect(jira(fetchFn).transitions('ABC-1')).rejects.toThrow('get transitions failed: 400');
  });
});

describe('store: which tickets the bot filed where', () => {
  it('knows a key only in the chat it was filed from', () => {
    const s = new Store(':memory:');
    s.saveFiled(CHAT, 41, ['ABC-5']);
    expect(s.isFiled(CHAT, 'ABC-5')).toBe(true);
    expect(s.isFiled(-2002, 'ABC-5')).toBe(false);
    expect(s.isFiled(CHAT, 'ABC-6')).toBe(false);
  });
});

describe('close config', () => {
  const base = {
    TELEGRAM_BOT_TOKEN: 't',
    ANTHROPIC_API_KEY: 'k',
    JIRA_EMAIL: 'e',
    JIRA_API_TOKEN: 'j',
    JIRA_BASE_URL: 'https://example.atlassian.net',
    JIRA_PROJECT_KEY: 'ABC',
  };

  it('defaults to /close and /cancel, discovered transitions, Done and Won\'t Do', () => {
    const c = loadConfig(base);
    expect(c.CLOSE_COMMANDS).toEqual(['close']);
    expect(c.CANCEL_COMMANDS).toEqual(['cancel']);
    expect(c.CLOSE_PHRASES).toEqual([]);
    expect(c.CANCEL_PHRASES).toEqual([]);
    expect(c.JIRA_CLOSE_TRANSITION).toEqual([]);
    expect(c.JIRA_CANCEL_TRANSITION).toEqual([]);
    expect(c.JIRA_CLOSE_RESOLUTION).toBe('Done');
    expect(c.JIRA_CANCEL_RESOLUTION).toBe("Won't Do");
  });

  it('reads commands, phrases and transitions, and an empty list turns an action off', () => {
    const c = loadConfig({
      ...base,
      CLOSE_COMMANDS: 'Close, done',
      CLOSE_PHRASES: 'закрий тікет',
      CANCEL_COMMANDS: '',
      JIRA_CANCEL_TRANSITION: '41, Cancelled',
      JIRA_CANCEL_RESOLUTION: '',
    });
    expect(c.CLOSE_COMMANDS).toEqual(['close', 'done']);
    expect(c.CLOSE_PHRASES).toEqual(['закрий тікет']);
    expect(c.CANCEL_COMMANDS).toEqual([]);
    expect(c.JIRA_CANCEL_TRANSITION).toEqual(['41', 'Cancelled']);
    expect(c.JIRA_CANCEL_RESOLUTION).toBe('');
  });

  it('rejects a bad command name and a command used for two things', () => {
    expect(() => loadConfig({ ...base, CLOSE_COMMANDS: 'закрити' })).toThrow('invalid environment: CLOSE_COMMANDS');
    expect(() => loadConfig({ ...base, CANCEL_COMMANDS: 'close' })).toThrow('invalid environment: CANCEL_COMMANDS');
    expect(() => loadConfig({ ...base, CLOSE_COMMANDS: 'ticket' })).toThrow('invalid environment: CLOSE_COMMANDS');
    expect(() => loadConfig({ ...base, TRIGGER_COMMANDS: '' })).toThrow('invalid environment: TRIGGER_COMMANDS');
  });
});
