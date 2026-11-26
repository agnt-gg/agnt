/**
 * The X (Twitter) plugin against a fake X API: the manifest and the code agree,
 * every v1.1 action keeps its name and output shape, the new actions send what
 * X's OpenAPI spec (docs.x.com/openapi.json, v2.175) asks for, and X's failures
 * come back as stable codes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import util from 'node:util';

import twitter from '../../../../plugins/dev/twitter-plugin/twitter-api.js';
import { sniffMediaType, assertPublicHttpsUrl, classifyXError } from '../../../../plugins/dev/twitter-plugin/x-client.js';
import manifest from '../../../../plugins/dev/twitter-plugin/manifest.json' with { type: 'json' };
import pkg from '../../../../plugins/dev/twitter-plugin/package.json' with { type: 'json' };

const TOKEN = 'x-user-token-7f3a9c';
const AUTH = { __auth: { token: TOKEN } };
const ME = { id: '1001', username: 'agnt_tester', name: 'AGNT Tester' };
const schema = manifest.tools[0].schema;

const V1_1_ACTIONS = ['POST', 'DELETE', 'REPLY', 'QUOTE_TWEET', 'LIKE', 'UNLIKE', 'RETWEET', 'UNRETWEET', 'GET_ME', 'GET_TWEET', 'GET_TWEETS', 'GET_TIMELINE', 'SEARCH', 'ADVANCED_SEARCH', 'GET_PROFILE', 'GET_CONVERSATION', 'MONITOR_REPLIES', 'CHECK_MENTIONS', 'FOLLOW', 'UNFOLLOW', 'BULK_UNFOLLOW'];
const V1_1_PARAMS = { action: 'string', text: 'string', tweetId: 'string', userId: 'string', targetUserId: 'string', userIds: 'array', maxResults: 'number', query: 'string', sortOrder: 'string', conversationId: 'string', startTime: 'string', endTime: 'string', sinceId: 'string', untilId: 'string', fromUser: 'string', toUser: 'string', mentionsUser: 'string', excludeRetweets: 'boolean', excludeReplies: 'boolean', onlyVerified: 'boolean', minLikes: 'number', minRetweets: 'number' };

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

/** A fake api.x.com: routes are [method, pathRegex, handler(url, body, call)]. Records every call. */
function fakeX(routes) {
  const calls = [];
  const fetchMock = vi.fn(async (input, init = {}) => {
    const url = new URL(String(input));
    const method = (init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : undefined;
    const call = { method, url, path: url.pathname, query: Object.fromEntries(url.searchParams), body, headers: init.headers || {} };
    calls.push(call);
    if (url.origin !== 'https://api.x.com') throw new Error(`request left api.x.com: ${url}`);
    if (method === 'GET' && url.pathname === '/2/users/me') return json(200, { data: ME });
    for (const [m, re, handler] of routes) {
      if (m === method && re.test(url.pathname)) return handler(url, body, call);
    }
    throw new Error(`unexpected ${method} ${url.pathname}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock, find: (method, re) => calls.filter((c) => c.method === method && re.test(c.path)) };
}

const tweet = (id, author_id = '2002', extra = {}) => ({ id, text: `post ${id}`, author_id, ...extra });
const userBy = (username, id) => ({ id, username, name: username });

let consoleLines;
beforeEach(() => {
  twitter.meCache.clear();
  twitter.sleep = async () => {};
  twitter.bulkDelayMs = 0;
  twitter.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  consoleLines = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    vi.spyOn(console, level).mockImplementation((...args) => consoleLines.push(util.format(...args)));
  }
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  twitter.lookup = undefined;
});

describe('manifest and code', () => {
  it('lists exactly the actions the tool handles', () => {
    expect(schema.parameters.action.options).toEqual(twitter.actions);
  });

  it('keeps every v1.1 action', () => {
    for (const action of V1_1_ACTIONS) expect(twitter.actions).toContain(action);
  });

  it('keeps every v1.1 parameter with its type', () => {
    for (const [name, type] of Object.entries(V1_1_PARAMS)) expect(schema.parameters[name]?.type, name).toBe(type);
  });

  it('only shows parameters for actions that exist', () => {
    for (const [name, spec] of Object.entries(schema.parameters)) {
      for (const action of [].concat(spec.conditional?.value || [])) expect(twitter.actions, `${name} -> ${action}`).toContain(action);
    }
  });

  it('is one tool on the shared twitter sign-in, versioned with its package, with no dependencies', () => {
    expect(manifest.tools).toHaveLength(1);
    expect(manifest.tools[0].type).toBe(twitter.name);
    expect(schema.type).toBe(twitter.name);
    expect(schema.authRequired).toBe('oauth');
    expect(schema.authProvider).toBe('twitter');
    expect(pkg.version).toBe(manifest.version);
    expect(pkg.type).toBe('module');
    expect(pkg.dependencies).toBeUndefined();
  });

  it('asks for the same permissions as 1.1.1, so it updates without a new consent', () => {
    expect(manifest.permissions).toEqual({ capabilities: ['network'], domains: [] });
  });
});

describe('requests', () => {
  it('without a connection asks to connect and calls nothing', async () => {
    const x = fakeX([]);
    const out = await twitter.execute({ action: 'GET_ME' });
    expect(out).toMatchObject({ success: false, code: 'CONNECTION_REQUIRED' });
    expect(x.calls).toHaveLength(0);
  });

  it('reports an unknown action', async () => {
    fakeX([]);
    expect(await twitter.execute({ ...AUTH, action: 'NOPE' })).toMatchObject({ success: false, code: 'INVALID_INPUT' });
  });

  it('calls api.x.com/2 with the connection token', async () => {
    const x = fakeX([]);
    const out = await twitter.execute({ ...AUTH, action: 'get_me' });
    expect(out).toEqual({ success: true, userProfile: ME });
    expect(x.calls[0].url.origin).toBe('https://api.x.com');
    expect(x.calls[0].headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('looks up the connected account once per token', async () => {
    const x = fakeX([[ 'POST', /^\/2\/users\/1001\/likes$/, () => json(200, { data: { liked: true } }) ]]);
    await twitter.execute({ ...AUTH, action: 'LIKE', tweetId: '1' });
    await twitter.execute({ ...AUTH, action: 'LIKE', tweetId: '2' });
    expect(x.find('GET', /^\/2\/users\/me$/)).toHaveLength(1);
  });
});

describe('v1.1 actions keep their output shapes', () => {
  it('POST', async () => {
    const x = fakeX([[ 'POST', /^\/2\/tweets$/, () => json(201, { data: { id: '555', text: 'hello' } }) ]]);
    const out = await twitter.execute({ ...AUTH, action: 'POST', text: 'hello' });
    expect(out).toMatchObject({ success: true, tweetId: '555', url: 'https://x.com/i/status/555' });
    expect(x.calls[0].body).toEqual({ text: 'hello' });
  });

  it('REPLY and QUOTE_TWEET accept post URLs', async () => {
    const x = fakeX([[ 'POST', /^\/2\/tweets$/, () => json(201, { data: { id: '600', text: 'ok' } }) ]]);
    const reply = await twitter.execute({ ...AUTH, action: 'REPLY', tweetId: 'https://x.com/someone/status/42', text: 'yes' });
    const quote = await twitter.execute({ ...AUTH, action: 'QUOTE_TWEET', tweetId: '43', text: 'look' });
    expect(reply).toMatchObject({ success: true, replyTweetId: '600', repliedToTweetId: '42' });
    expect(quote).toMatchObject({ success: true, quoteTweetId: '600', quotedTweetId: '43' });
    expect(x.calls[0].body.reply).toEqual({ in_reply_to_tweet_id: '42' });
    expect(x.calls[1].body.quote_tweet_id).toBe('43');
  });

  it('SEARCH builds the query, asks X for its minimum page and returns what was asked for, with authors', async () => {
    const x = fakeX([[ 'GET', /^\/2\/tweets\/search\/recent$/, () => json(200, {
      data: [tweet('1'), tweet('2'), tweet('3'), tweet('4')],
      includes: { users: [userBy('alice', '2002')] },
      meta: { result_count: 4 },
    }) ]]);
    const out = await twitter.execute({ ...AUTH, action: 'ADVANCED_SEARCH', query: 'agents', fromUser: '@alice', excludeRetweets: 'true', minLikes: 50, maxResults: 3 });
    const call = x.calls[0];
    expect(call.query.query).toBe('agents from:alice -is:retweet min_likes:50');
    expect(call.query.max_results).toBe('10');
    expect(call.query.expansions).toContain('author_id');
    expect(out.success).toBe(true);
    expect(out.searchResults).toHaveLength(3);
    expect(out.searchResults[0]).toMatchObject({ author_username: 'alice', url: 'https://x.com/alice/status/1' });
  });

  it('ADVANCED_SEARCH and COUNT_POSTS use the min_likes and min_reposts operators', async () => {
    const x = fakeX([
      [ 'GET', /^\/2\/tweets\/search\/recent$/, () => json(200, { data: [], meta: { result_count: 0 } }) ],
      [ 'GET', /^\/2\/tweets\/counts\/recent$/, () => json(200, { data: [], meta: { total_tweet_count: 0 } }) ],
    ]);
    const filters = { query: 'agents', minLikes: '100', minRetweets: 5 };
    const search = await twitter.execute({ ...AUTH, action: 'ADVANCED_SEARCH', ...filters });
    const counts = await twitter.execute({ ...AUTH, action: 'COUNT_POSTS', ...filters });
    expect(search.query).toBe('agents min_likes:100 min_reposts:5');
    expect(counts.query).toBe('agents min_likes:100 min_reposts:5');
    for (const call of x.calls) expect(call.query.query).not.toMatch(/min_faves|min_retweets/);
  });

  it('GET_TIMELINE without a user reads the connected account home timeline', async () => {
    const x = fakeX([[ 'GET', /^\/2\/users\/1001\/timelines\/reverse_chronological$/, () => json(200, { data: [tweet('9')], meta: {} }) ]]);
    const out = await twitter.execute({ ...AUTH, action: 'GET_TIMELINE' });
    expect(out).toMatchObject({ success: true, user: ME });
    expect(out.timeline.map((t) => t.id)).toEqual(['9']);
    expect(x.find('GET', /reverse_chronological/)).toHaveLength(1);
  });

  it('FOLLOW resolves the username and reports it', async () => {
    const x = fakeX([
      [ 'GET', /^\/2\/users\/by\/username\/bob$/, () => json(200, { data: userBy('bob', '3003') }) ],
      [ 'POST', /^\/2\/users\/1001\/following$/, () => json(200, { data: { following: true } }) ],
    ]);
    const out = await twitter.execute({ ...AUTH, action: 'FOLLOW', targetUserId: 'https://x.com/bob' });
    expect(out).toMatchObject({ success: true, followedUserId: '3003', followedUsername: 'bob' });
    expect(x.find('POST', /following$/)[0].body).toEqual({ target_user_id: '3003' });
  });

  it('BULK_UNFOLLOW reports each user and stops when X runs out of credits', async () => {
    let n = 0;
    fakeX([
      [ 'GET', /^\/2\/users\/\d+$/, (url) => json(200, { data: { id: url.pathname.split('/').pop(), username: 'u' } }) ],
      [ 'DELETE', /^\/2\/users\/1001\/following\/\d+$/, () => (++n === 2 ? json(402, { title: 'CreditsDepleted', detail: 'Insufficient credits' }) : json(200, { data: { following: false } })) ],
    ]);
    const out = await twitter.execute({ ...AUTH, action: 'BULK_UNFOLLOW', userIds: ['11', '12', '13'] });
    expect(out.summary).toEqual({ attempted: 2, successful: 1, failed: 1 });
    expect(out.errors[0].code).toBe('X_CREDITS_EXHAUSTED');
  });
});

describe('posting', () => {
  it('POST carries media, a poll setting and reply settings in the shape X documents', async () => {
    const x = fakeX([[ 'POST', /^\/2\/tweets$/, () => json(201, { data: { id: '7', text: '' } }) ]]);
    await twitter.execute({ ...AUTH, action: 'POST', text: 'pic', mediaIds: '111,222', replySettings: 'following', madeWithAi: true });
    await twitter.execute({ ...AUTH, action: 'POST', text: 'vote', pollOptions: 'yes\nno', pollDurationMinutes: 60 });
    expect(x.calls[0].body).toEqual({ text: 'pic', media: { media_ids: ['111', '222'] }, reply_settings: 'following', made_with_ai: true });
    expect(x.calls[1].body).toEqual({ text: 'vote', poll: { options: ['yes', 'no'], duration_minutes: 60 } });
  });

  it('refuses media and a poll together before calling X', async () => {
    const x = fakeX([]);
    const out = await twitter.execute({ ...AUTH, action: 'POST', text: 'x', mediaIds: '1', pollOptions: 'a\nb' });
    expect(out).toMatchObject({ success: false, code: 'INVALID_INPUT' });
    expect(x.calls).toHaveLength(0);
  });

  it('POST_THREAD chains each post as a reply to the one before', async () => {
    let id = 100;
    const x = fakeX([[ 'POST', /^\/2\/tweets$/, () => json(201, { data: { id: String(++id), text: '' } }) ]]);
    const out = await twitter.execute({ ...AUTH, action: 'POST_THREAD', text: 'one\n---\ntwo\n---\nthree' });
    expect(out).toMatchObject({ success: true, tweetIds: ['101', '102', '103'], threadUrl: 'https://x.com/i/status/101' });
    expect(x.calls.map((c) => c.body.reply?.in_reply_to_tweet_id)).toEqual([undefined, '101', '102']);
  });

  it('POST_THREAD that fails part way returns what was posted', async () => {
    let n = 0;
    fakeX([[ 'POST', /^\/2\/tweets$/, () => (++n === 2 ? json(403, { detail: 'You are not allowed to create a Tweet with duplicate content.' }) : json(201, { data: { id: `p${n}` } })) ]]);
    const out = await twitter.execute({ ...AUTH, action: 'POST_THREAD', thread: ['a', 'b', 'c'] });
    expect(out.success).toBe(false);
    expect(out.tweetIds).toEqual(['p1']);
    expect(out.error).toContain('duplicate content');
  });
});

describe('bookmarks, DMs, lists and discovery', () => {
  it('GET_BOOKMARKS follows pages until it has maxResults', async () => {
    const x = fakeX([[ 'GET', /^\/2\/users\/1001\/bookmarks$/, (url) => json(200, url.searchParams.get('pagination_token')
      ? { data: [tweet('3'), tweet('4')], meta: { result_count: 2 } }
      : { data: [tweet('1'), tweet('2')], meta: { result_count: 2, next_token: 'p2' } }) ]]);
    const out = await twitter.execute({ ...AUTH, action: 'GET_BOOKMARKS', maxResults: 3, maxPages: 5 });
    expect(out.bookmarks.map((t) => t.id)).toEqual(['1', '2', '3']);
    expect(x.find('GET', /bookmarks$/).map((c) => c.query.max_results)).toEqual(['3', '1']);
    expect(out.nextToken).toBeNull();
  });

  it('ADD_BOOKMARK and REMOVE_BOOKMARK', async () => {
    const x = fakeX([
      [ 'POST', /^\/2\/users\/1001\/bookmarks$/, () => json(200, { data: { bookmarked: true } }) ],
      [ 'DELETE', /^\/2\/users\/1001\/bookmarks\/77$/, () => json(200, { data: { bookmarked: false } }) ],
    ]);
    expect(await twitter.execute({ ...AUTH, action: 'ADD_BOOKMARK', tweetId: '77', folderId: 'f1' })).toMatchObject({ success: true, bookmarked: true });
    expect(await twitter.execute({ ...AUTH, action: 'REMOVE_BOOKMARK', tweetId: '77' })).toMatchObject({ success: true, bookmarked: false });
    expect(x.find('POST', /bookmarks$/)[0].body).toEqual({ tweet_id: '77', folder_id: 'f1' });
  });

  it('SEND_DM resolves the recipient and sends text with one media attachment', async () => {
    const x = fakeX([
      [ 'GET', /^\/2\/users\/by\/username\/carol$/, () => json(200, { data: userBy('carol', '4004') }) ],
      [ 'POST', /^\/2\/dm_conversations\/with\/4004\/messages$/, () => json(201, { data: { dm_conversation_id: '1001-4004', dm_event_id: 'e1' } }) ],
    ]);
    const out = await twitter.execute({ ...AUTH, action: 'SEND_DM', targetUserId: '@carol', text: 'hi', mediaIds: 'm1' });
    expect(out).toMatchObject({ success: true, dmConversationId: '1001-4004', dmEventId: 'e1' });
    expect(x.find('POST', /messages$/)[0].body).toEqual({ text: 'hi', attachments: [{ media_id: 'm1' }] });
  });

  it('CREATE_LIST sends name, description and private', async () => {
    const x = fakeX([[ 'POST', /^\/2\/lists$/, () => json(201, { data: { id: 'L1', name: 'Agents' } }) ]]);
    const out = await twitter.execute({ ...AUTH, action: 'CREATE_LIST', name: 'Agents', description: 'people building agents', isPrivate: 'true' });
    expect(out).toMatchObject({ success: true, list: { id: 'L1' } });
    expect(x.calls[0].body).toEqual({ name: 'Agents', description: 'people building agents', private: true });
  });

  it('GET_CREDITS reports the balance', async () => {
    fakeX([[ 'GET', /^\/2\/usage\/credits$/, () => json(200, { data: { total_balance: 45, prepaid_balance: 25, free_balance: 20, free_grants: [{ amount: 20, expires_at: '2027-02-23' }] } }) ]]);
    expect(await twitter.execute({ ...AUTH, action: 'GET_CREDITS' })).toEqual({
      success: true,
      credits: { totalBalance: 45, prepaidBalance: 25, freeBalance: 20, freeGrants: [{ amount: 20, expires_at: '2027-02-23' }] },
    });
  });

  it('GET_TRENDS defaults to worldwide', async () => {
    const x = fakeX([[ 'GET', /^\/2\/trends\/by\/woeid\/1$/, () => json(200, { data: [{ trend_name: '#AI', tweet_count: 10 }] }) ]]);
    expect(await twitter.execute({ ...AUTH, action: 'GET_TRENDS' })).toMatchObject({ success: true, woeid: 1, trends: [{ trend_name: '#AI' }] });
    expect(x.calls[0].query.max_trends).toBe('20');
  });

  it('API_REQUEST passes method, path, query and body through', async () => {
    const x = fakeX([[ 'PUT', /^\/2\/tweets\/5\/hidden$/, () => json(200, { data: { hidden: true } }) ]]);
    const out = await twitter.execute({ ...AUTH, action: 'API_REQUEST', method: 'put', path: '/2/tweets/5/hidden', queryParams: '{"a":"1"}', body: { hidden: true } });
    expect(out).toMatchObject({ success: true, data: { data: { hidden: true } } });
    expect(x.calls[0]).toMatchObject({ method: 'PUT', query: { a: '1' }, body: { hidden: true } });
  });

  it.each(['https://evil.example/2/users/me', '/1.1/statuses/update.json', '/2/../oauth2/token', '//evil.example/2/x', '/2/users/me#x'])('API_REQUEST refuses %s', async (badPath) => {
    const x = fakeX([]);
    expect(await twitter.execute({ ...AUTH, action: 'API_REQUEST', path: badPath })).toMatchObject({ success: false, code: 'INVALID_INPUT' });
    expect(x.calls).toHaveLength(0);
  });
});

describe('X failures', () => {
  const failWith = (status, body, headers) => fakeX([[ 'GET', /^\/2\/users\/1001\/bookmarks$/, () => json(status, body, headers) ]]);

  it.each([
    [401, { title: 'Unauthorized', detail: 'Unauthorized' }, 'RECONNECT_REQUIRED'],
    [402, { title: 'CreditsDepleted', detail: 'Your enrolled account does not have any credits' }, 'X_CREDITS_EXHAUSTED'],
    [403, { reason: 'client-not-enrolled', detail: 'must use keys and tokens from a Twitter developer App that is attached to a Project' }, 'X_APP_NOT_ENROLLED'],
    [403, { title: 'Forbidden', detail: 'Missing required OAuth 2.0 scope: bookmark.read' }, 'X_SCOPE_MISSING'],
    [404, { title: 'Not Found Error', detail: 'Could not find user' }, 'X_NOT_FOUND'],
    [500, { title: 'Internal Error' }, 'X_API_ERROR'],
  ])('HTTP %i maps to a stable code', async (status, body, code) => {
    failWith(status, body);
    const out = await twitter.execute({ ...AUTH, action: 'GET_BOOKMARKS' });
    expect(out).toMatchObject({ success: false, code, status });
  });

  it('a rate limit says when to retry', async () => {
    failWith(429, { title: 'Too Many Requests' }, { 'x-rate-limit-reset': '1795700000' });
    const out = await twitter.execute({ ...AUTH, action: 'GET_BOOKMARKS' });
    expect(out).toMatchObject({ success: false, code: 'X_RATE_LIMITED', retryAt: new Date(1795700000 * 1000).toISOString() });
  });

  it('a bare Forbidden on an action that needs a newer permission says which one and to reconnect', async () => {
    const bare = { title: 'Forbidden', type: 'about:blank', status: 403, detail: 'Forbidden' };
    fakeX([
      [ 'GET', /^\/2\/users\/1001\/owned_lists$/, () => json(403, bare) ],
      [ 'GET', /^\/2\/users\/1001\/bookmarks$/, () => json(403, bare) ],
    ]);
    const lists = await twitter.execute({ ...AUTH, action: 'GET_OWNED_LISTS' });
    const bookmarks = await twitter.execute({ ...AUTH, action: 'GET_BOOKMARKS' });
    expect(lists).toMatchObject({ success: false, code: 'X_SCOPE_MISSING', status: 403 });
    expect(lists.error).toContain('list.read');
    expect(lists.error).toContain('Reconnect X');
    expect(bookmarks).toMatchObject({ success: false, code: 'X_FORBIDDEN', status: 403 });
  });

  it('the spend cap is told apart from a rate limit', () => {
    expect(classifyXError(429, { title: 'UsageCapExceeded', detail: 'Usage cap exceeded' }).code).toBe('X_SPEND_CAP_REACHED');
  });

  it('results and logs carry no connection token or post text', async () => {
    failWith(402, { title: 'CreditsDepleted' });
    const out = await twitter.execute({ ...AUTH, action: 'GET_BOOKMARKS' });
    fakeX([[ 'POST', /^\/2\/tweets$/, () => json(201, { data: { id: '1' } }) ]]);
    const ok = await twitter.execute({ ...AUTH, action: 'POST', text: 'hello' });
    expect(JSON.stringify([out, ok])).not.toContain(TOKEN);
    expect(consoleLines.join('\n')).not.toContain(TOKEN);
    expect(consoleLines.join('\n')).not.toContain('hello');
  });
});

describe('media', () => {
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
  const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(5 * 1024 * 1024, 2)]);

  it('recognises images and video by their bytes, and nothing else', () => {
    expect(sniffMediaType(PNG)).toBe('image/png');
    expect(sniffMediaType(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]))).toBe('image/jpeg');
    expect(sniffMediaType(Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(20)]))).toBe('image/gif');
    expect(sniffMediaType(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)]))).toBe('image/webp');
    expect(sniffMediaType(MP4.subarray(0, 32))).toBe('video/mp4');
    expect(sniffMediaType(Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from('ftypqt  '), Buffer.alloc(8)]))).toBe('video/quicktime');
    expect(sniffMediaType(Buffer.from('just some plain text notes'))).toBeNull();
  });

  it('uploads an image in one request and sets its alt text', async () => {
    const x = fakeX([
      [ 'POST', /^\/2\/media\/upload$/, () => json(200, { data: { id: 'M1', media_key: '3_M1', size: PNG.length } }) ],
      [ 'POST', /^\/2\/media\/metadata$/, () => json(200, { data: { id: 'M1' } }) ],
    ]);
    const out = await twitter.execute({ ...AUTH, action: 'UPLOAD_MEDIA', mediaBase64: PNG.toString('base64'), altText: 'a chart' });
    expect(out).toMatchObject({ success: true, mediaId: 'M1', mediaKey: '3_M1', mediaType: 'image/png', source: 'base64', altText: 'a chart' });
    expect(x.find('POST', /upload$/)[0].body).toEqual({ media: PNG.toString('base64'), media_category: 'tweet_image' });
    expect(x.find('POST', /metadata$/)[0].body).toEqual({ id: 'M1', metadata: { alt_text: { text: 'a chart' } } });
  });

  it('uploads video in chunks and waits for X to process it', async () => {
    let polls = 0;
    const x = fakeX([
      [ 'POST', /^\/2\/media\/upload\/initialize$/, () => json(200, { data: { id: 'V1', media_key: '7_V1' } }) ],
      [ 'POST', /^\/2\/media\/upload\/V1\/append$/, () => json(200, {}) ],
      [ 'POST', /^\/2\/media\/upload\/V1\/finalize$/, () => json(200, { data: { id: 'V1', processing_info: { state: 'pending', check_after_secs: 1 } } }) ],
      [ 'GET', /^\/2\/media\/upload$/, () => json(200, { data: { id: 'V1', processing_info: { state: ++polls < 2 ? 'in_progress' : 'succeeded' } } }) ],
    ]);
    const out = await twitter.execute({ ...AUTH, action: 'UPLOAD_MEDIA', mediaBase64: `data:video/mp4;base64,${MP4.toString('base64')}` });
    expect(out).toMatchObject({ success: true, mediaId: 'V1', mediaType: 'video/mp4', processingState: 'succeeded' });
    expect(x.find('POST', /initialize$/)[0].body).toEqual({ media_type: 'video/mp4', total_bytes: MP4.length, media_category: 'tweet_video' });
    expect(x.find('POST', /append$/).map((c) => c.body.segment_index)).toEqual([0, 1, 2]);
    expect(x.find('GET', /^\/2\/media\/upload$/)[0].query).toEqual({ media_id: 'V1', command: 'STATUS' });
  });

  it('refuses data that is not an image or video, without uploading', async () => {
    const x = fakeX([]);
    const out = await twitter.execute({ ...AUTH, action: 'UPLOAD_MEDIA', mediaBase64: Buffer.from('meeting notes, not a picture\n').toString('base64') });
    expect(out).toMatchObject({ success: false, code: 'INVALID_INPUT' });
    expect(x.calls).toHaveLength(0);
  });

  it.each(['http://example.com/a.png', 'https://localhost/a.png', 'https://127.0.0.1/a.png', 'https://10.1.2.3/a.png', 'https://[::1]/a.png', 'https://printer.local/a.png'])('refuses mediaUrl %s', async (url) => {
    await expect(assertPublicHttpsUrl(url, { lookup: async () => [{ address: '93.184.216.34' }] })).rejects.toThrow();
  });

  it('mediaUrl must resolve to a public address', async () => {
    await expect(assertPublicHttpsUrl('https://cdn.example.com/a.png', { lookup: async () => [{ address: '192.168.1.20' }] })).rejects.toThrow(/public host/);
  });

  it('a mediaUrl redirect to a private address is refused', async () => {
    twitter.lookup = async (host) => [{ address: host === 'internal.example.com' ? '10.0.0.9' : '93.184.216.34' }];
    const fetchMock = vi.fn(async (input) => {
      const url = String(input);
      if (url === 'https://cdn.example.com/a.png') return new Response(null, { status: 302, headers: { location: 'https://internal.example.com/a.png' } });
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const out = await twitter.execute({ ...AUTH, action: 'UPLOAD_MEDIA', mediaUrl: 'https://cdn.example.com/a.png' });
    expect(out).toMatchObject({ success: false, code: 'INVALID_INPUT' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
