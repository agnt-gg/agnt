import crypto from 'node:crypto';
import { createXClient, XApiError, inputError, loadMedia, uploadMedia, mergeIncludes, assertApiPath } from './x-client.js';

/**
 * X (Twitter) API plugin tool: posts, threads, media, search, timelines,
 * bookmarks, lists, DMs, follows, likes, mutes, blocks, Spaces, trends, news,
 * communities, credits, plus API_REQUEST for any other /2/ endpoint.
 *
 * Reads request the legacy `tweet.*` parameter names. X still accepts them and
 * answers with tweet-named keys (referenced_tweets, includes.tweets), which is
 * what existing workflows read; the newer post.* names rename those keys.
 */

const TWEET_FIELDS = 'created_at,text,author_id,conversation_id,public_metrics,referenced_tweets,entities,attachments,lang,possibly_sensitive,reply_settings,note_tweet';
const USER_FIELDS = 'created_at,description,location,name,profile_image_url,protected,public_metrics,url,username,verified,verified_type';
const MEDIA_FIELDS = 'type,url,preview_image_url,alt_text,public_metrics,duration_ms,height,width,variants';
const LIST_FIELDS = 'created_at,description,follower_count,id,member_count,name,private';
const SPACE_FIELDS = 'created_at,ended_at,id,is_ticketed,lang,participant_count,scheduled_start,started_at,state,subscriber_count,title,updated_at';
const COMMUNITY_FIELDS = 'access,created_at,description,id,join_policy,member_count,name';
const NEWS_FIELDS = 'category,contexts,disclaimer,hook,id,keywords,name,summary,updated_at';
const DM_EVENT_FIELDS = 'id,text,event_type,created_at,dm_conversation_id,sender_id,participant_ids,attachments,entities';

// Expansions are billed like direct reads, so callers choose how much to hydrate.
const EXPANSIONS = {
  minimal: [],
  standard: ['author_id', 'attachments.media_keys'],
  full: ['author_id', 'attachments.media_keys', 'referenced_tweets.id', 'referenced_tweets.id.author_id'],
};

const REPLY_SETTINGS = ['following', 'mentionedUsers', 'subscribers', 'verified'];

// X permissions the twitter sign-in added in plugin 1.2.0. A connection made
// before then lacks them, and X answers a bare 403 "Forbidden".
const ADDED_SCOPES = {
  'list.read': ['GET_OWNED_LISTS', 'GET_FOLLOWED_LISTS', 'GET_PINNED_LISTS', 'GET_LIST_MEMBERSHIPS', 'GET_LIST', 'GET_LIST_TWEETS', 'GET_LIST_MEMBERS', 'GET_LIST_FOLLOWERS', 'GET_COMMUNITY'],
  'list.write': ['CREATE_LIST', 'UPDATE_LIST', 'DELETE_LIST', 'ADD_LIST_MEMBER', 'REMOVE_LIST_MEMBER', 'FOLLOW_LIST', 'UNFOLLOW_LIST', 'PIN_LIST', 'UNPIN_LIST'],
  'mute.read': ['GET_MUTED'],
  'mute.write': ['MUTE', 'UNMUTE'],
  'space.read': ['SEARCH_SPACES', 'GET_SPACE', 'GET_SPACES_BY_CREATOR'],
  'tweet.moderate.write': ['HIDE_REPLY', 'UNHIDE_REPLY'],
};
const SCOPE_OF_ACTION = Object.fromEntries(Object.entries(ADDED_SCOPES).flatMap(([scope, actions]) => actions.map((action) => [action, scope])));
const MAX_POST_CHARS = 25000;
const MAX_DM_CHARS = 10000;
const ME_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Parameter helpers
// ---------------------------------------------------------------------------

function toList(value) {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  const text = String(value).trim();
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed.map((item) => String(item).trim()).filter(Boolean);
    } catch {
      // fall through to delimiter splitting
    }
  }
  return text
    .split(text.includes('\n') ? /\r?\n/ : /,/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function toBool(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return ['true', '1', 'yes', 'on'].includes(value.trim().toLowerCase());
  return Boolean(value);
}

function toObject(value, label) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(String(value));
  } catch {
    throw inputError(`${label} must be a JSON object.`);
  }
}

function normalizeTweetId(value) {
  const text = String(value || '').trim();
  const match = text.match(/(?:twitter\.com|x\.com)\/[^/]+\/status(?:es)?\/(\d+)/i) || text.match(/^(\d+)$/);
  return match ? match[1] : text;
}

function normalizeUsername(value) {
  const text = String(value || '').trim();
  const urlMatch = text.match(/(?:twitter\.com|x\.com)\/([^/?#]+)/i);
  return (urlMatch ? urlMatch[1] : text).replace(/^@/, '').trim();
}

function normalize(params) {
  const p = { ...params };
  if (p.tweetId) p.tweetId = normalizeTweetId(p.tweetId);
  if (p.tweetIds !== undefined) p.tweetIds = toList(p.tweetIds).map(normalizeTweetId);
  if (p.userId) p.userId = normalizeUsername(p.userId);
  if (p.targetUserId) p.targetUserId = normalizeUsername(p.targetUserId);
  if (p.userIds !== undefined) p.userIds = toList(p.userIds).map(normalizeUsername);
  return p;
}

function requireParam(params, name, label = name) {
  const value = params[name];
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length)) {
    throw inputError(`${label} is required for ${params.action}.`);
  }
  return value;
}

function want(params, fallback, cap = 1000) {
  const n = Math.floor(Number(params.maxResults));
  return Math.max(1, Math.min(cap, Number.isFinite(n) && n > 0 ? n : fallback));
}

function pages(params) {
  const n = Math.floor(Number(params.maxPages));
  return Math.max(1, Math.min(10, Number.isFinite(n) && n > 0 ? n : 1));
}

function detailOf(params, fallback) {
  const detail = String(params.detail || fallback).toLowerCase();
  return EXPANSIONS[detail] ? detail : fallback;
}

function tweetQuery(detail) {
  const expansions = EXPANSIONS[detail];
  return expansions.length
    ? { 'tweet.fields': TWEET_FIELDS, expansions: expansions.join(','), 'user.fields': USER_FIELDS, 'media.fields': MEDIA_FIELDS }
    : { 'tweet.fields': TWEET_FIELDS };
}

function tweetUrl(tweetId, username = 'i') {
  return `https://x.com/${username}/status/${tweetId}`;
}

function enrichTweet(tweet, users = [], tweetsById = new Map(), mediaByKey = new Map()) {
  const author = users.find((user) => user.id === tweet.author_id);
  if (author) {
    tweet.author = author;
    tweet.author_username = author.username;
    tweet.author_name = author.name;
    tweet.url = tweetUrl(tweet.id, author.username);
  } else {
    tweet.url = tweetUrl(tweet.id);
  }
  if (tweet.referenced_tweets) {
    tweet.referenced_tweets = tweet.referenced_tweets.map((ref) => ({ ...ref, tweet: tweetsById.get(ref.id) || undefined }));
  }
  if (tweet.attachments?.media_keys) {
    tweet.media = tweet.attachments.media_keys.map((key) => mediaByKey.get(key)).filter(Boolean);
  }
  return tweet;
}

function enrichTweets({ data = [], includes = {} }) {
  const users = includes.users || [];
  const tweetsById = new Map((includes.tweets || []).map((tweet) => [tweet.id, tweet]));
  const mediaByKey = new Map((includes.media || []).map((media) => [media.media_key, media]));
  return data.map((tweet) => enrichTweet(tweet, users, tweetsById, mediaByKey));
}

function buildSearchQuery(params) {
  let query = String(params.query || '');
  if (params.fromUser) query += ` from:${normalizeUsername(params.fromUser)}`;
  if (params.toUser) query += ` to:${normalizeUsername(params.toUser)}`;
  if (params.mentionsUser) query += ` @${normalizeUsername(params.mentionsUser)}`;
  if (toBool(params.excludeRetweets)) query += ' -is:retweet';
  if (toBool(params.excludeReplies)) query += ' -is:reply';
  if (toBool(params.onlyVerified)) query += ' is:verified';
  if (params.minLikes) query += ` min_faves:${Number(params.minLikes)}`;
  if (params.minRetweets) query += ` min_retweets:${Number(params.minRetweets)}`;
  return query.trim();
}

function timeWindow(params) {
  return { start_time: params.startTime, end_time: params.endTime, since_id: params.sinceId, until_id: params.untilId };
}

function buildPostBody(params, { allowEmptyText = false } = {}) {
  const text = typeof params.text === 'string' ? params.text : params.text === undefined || params.text === null ? '' : String(params.text);
  const mediaIds = toList(params.mediaIds);
  const pollOptions = toList(params.pollOptions);
  if (!text.trim() && !mediaIds.length && !allowEmptyText) throw inputError(`text (or mediaIds) is required for ${params.action}.`);
  if (text.length > MAX_POST_CHARS) throw inputError(`Post text must be ${MAX_POST_CHARS} characters or fewer.`);

  const body = {};
  if (text.trim()) body.text = text;
  if (mediaIds.length) {
    if (mediaIds.length > 4) throw inputError('A post can carry at most 4 media items.');
    body.media = { media_ids: mediaIds };
  }
  if (pollOptions.length) {
    if (mediaIds.length) throw inputError('A post cannot carry both media and a poll.');
    if (pollOptions.length < 2 || pollOptions.length > 4) throw inputError('A poll needs 2 to 4 options.');
    const tooLong = pollOptions.find((option) => option.length > 25);
    if (tooLong) throw inputError(`Poll options are limited to 25 characters: "${tooLong}"`);
    const minutes = Math.floor(Number(params.pollDurationMinutes || 1440));
    if (!(minutes >= 5 && minutes <= 10080)) throw inputError('pollDurationMinutes must be between 5 and 10080 (7 days).');
    body.poll = { options: pollOptions, duration_minutes: minutes };
  }
  if (params.replySettings) {
    if (!REPLY_SETTINGS.includes(params.replySettings)) throw inputError(`replySettings must be one of ${REPLY_SETTINGS.join(', ')}.`);
    body.reply_settings = params.replySettings;
  }
  if (params.communityId) body.community_id = String(params.communityId);
  if (params.madeWithAi !== undefined && params.madeWithAi !== '') body.made_with_ai = toBool(params.madeWithAi);
  return body;
}

function dmMessage(params) {
  const text = params.text === undefined || params.text === null ? '' : String(params.text);
  const mediaIds = toList(params.mediaIds || params.mediaId);
  if (!text.trim() && !mediaIds.length) throw inputError(`text (or mediaId) is required for ${params.action}.`);
  if (text.length > MAX_DM_CHARS) throw inputError(`A direct message must be ${MAX_DM_CHARS} characters or fewer.`);
  const message = {};
  if (text.trim()) message.text = text;
  if (mediaIds.length) message.attachments = mediaIds.slice(0, 1).map((media_id) => ({ media_id }));
  return message;
}

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

// ---------------------------------------------------------------------------
// Actions. Each receives a context: { params, x, me(), user(), userIdOf(), meOr() }.
// ---------------------------------------------------------------------------

const ACTIONS = {
  // --- Posting ---------------------------------------------------------------
  async POST(ctx) {
    const res = await ctx.x.request('POST', '/2/tweets', { json: buildPostBody(ctx.params) });
    return { success: true, tweetId: res.data.id, url: tweetUrl(res.data.id), text: res.data.text };
  },

  async REPLY(ctx) {
    const tweetId = requireParam(ctx.params, 'tweetId');
    const body = { ...buildPostBody(ctx.params), reply: { in_reply_to_tweet_id: tweetId } };
    const res = await ctx.x.request('POST', '/2/tweets', { json: body });
    return { success: true, replyTweetId: res.data.id, repliedToTweetId: tweetId, url: tweetUrl(res.data.id) };
  },

  async QUOTE_TWEET(ctx) {
    const tweetId = requireParam(ctx.params, 'tweetId');
    requireParam(ctx.params, 'text');
    const body = { ...buildPostBody(ctx.params), quote_tweet_id: tweetId };
    const res = await ctx.x.request('POST', '/2/tweets', { json: body });
    return { success: true, quoteTweetId: res.data.id, quotedTweetId: tweetId, url: tweetUrl(res.data.id) };
  },

  async POST_THREAD(ctx) {
    const posts = ctx.params.thread !== undefined && ctx.params.thread !== '' ? toThread(ctx.params.thread) : toThread(ctx.params.text, true);
    if (posts.length < 2) throw inputError('POST_THREAD needs at least 2 posts: pass thread as a list, or separate posts in text with a line of ---');
    if (posts.length > 25) throw inputError('POST_THREAD posts at most 25 posts per run.');
    const tweetIds = [];
    let previous = null;
    for (const [index, text] of posts.entries()) {
      const body = index === 0 ? buildPostBody({ ...ctx.params, text }) : buildPostBody({ action: 'POST_THREAD', text });
      if (previous) body.reply = { in_reply_to_tweet_id: previous };
      try {
        const res = await ctx.x.request('POST', '/2/tweets', { json: body });
        previous = res.data.id;
        tweetIds.push(previous);
      } catch (error) {
        if (!tweetIds.length) throw error;
        return {
          success: false,
          error: `Posted ${tweetIds.length} of ${posts.length} posts, then X refused post ${index + 1}: ${error.message}`,
          code: error.code,
          tweetIds,
          urls: tweetIds.map((id) => tweetUrl(id)),
        };
      }
    }
    return { success: true, tweetIds, urls: tweetIds.map((id) => tweetUrl(id)), threadUrl: tweetUrl(tweetIds[0]) };
  },

  async DELETE(ctx) {
    const tweetId = requireParam(ctx.params, 'tweetId');
    const response = await ctx.x.request('DELETE', `/2/tweets/${tweetId}`);
    return { success: true, deletedTweetId: tweetId, response };
  },

  async HIDE_REPLY(ctx) {
    return setHidden(ctx, true);
  },

  async UNHIDE_REPLY(ctx) {
    return setHidden(ctx, false);
  },

  // --- Media -----------------------------------------------------------------
  async UPLOAD_MEDIA(ctx) {
    const media = await loadMedia(ctx.params, { fetchImpl: ctx.fetchImpl, lookup: ctx.lookup });
    const uploaded = await uploadMedia(ctx.x, media, { forDirectMessage: String(ctx.params.mediaPurpose || '').toLowerCase() === 'dm', sleepImpl: ctx.sleep });
    const result = { success: true, ...uploaded, source: media.source };
    if (ctx.params.altText) {
      await setAltText(ctx, uploaded.mediaId, ctx.params.altText);
      result.altText = String(ctx.params.altText);
    }
    return result;
  },

  async SET_MEDIA_ALT_TEXT(ctx) {
    const mediaId = requireParam(ctx.params, 'mediaId');
    const altText = requireParam(ctx.params, 'altText');
    await setAltText(ctx, mediaId, altText);
    return { success: true, mediaId, altText: String(altText) };
  },

  // --- Engagement ------------------------------------------------------------
  async LIKE(ctx) {
    const tweetId = requireParam(ctx.params, 'tweetId');
    const me = await ctx.me();
    const response = await ctx.x.request('POST', `/2/users/${me.id}/likes`, { json: { tweet_id: tweetId } });
    return { success: true, likedTweetId: tweetId, response };
  },

  async UNLIKE(ctx) {
    const tweetId = requireParam(ctx.params, 'tweetId');
    const me = await ctx.me();
    const response = await ctx.x.request('DELETE', `/2/users/${me.id}/likes/${tweetId}`);
    return { success: true, unlikedTweetId: tweetId, response };
  },

  async RETWEET(ctx) {
    const tweetId = requireParam(ctx.params, 'tweetId');
    const me = await ctx.me();
    const response = await ctx.x.request('POST', `/2/users/${me.id}/retweets`, { json: { tweet_id: tweetId } });
    return { success: true, retweetedTweetId: tweetId, response };
  },

  async UNRETWEET(ctx) {
    const tweetId = requireParam(ctx.params, 'tweetId');
    const me = await ctx.me();
    const response = await ctx.x.request('DELETE', `/2/users/${me.id}/retweets/${tweetId}`);
    return { success: true, unretweetedTweetId: tweetId, response };
  },

  async GET_LIKING_USERS(ctx) {
    return usersOfTweet(ctx, 'liking_users');
  },

  async GET_RETWEETED_BY(ctx) {
    return usersOfTweet(ctx, 'retweeted_by');
  },

  async GET_QUOTE_TWEETS(ctx) {
    const tweetId = requireParam(ctx.params, 'tweetId');
    const page = await ctx.x.paginate(`/2/tweets/${tweetId}/quote_tweets`, {
      query: tweetQuery(detailOf(ctx.params, 'standard')),
      want: want(ctx.params, 10, 500),
      pageMin: 10,
      pageMax: 100,
      maxPages: pages(ctx.params),
      paginationToken: ctx.params.paginationToken,
    });
    return { success: true, quotes: enrichTweets(page), includes: page.includes, nextToken: page.nextToken };
  },

  async GET_LIKED_TWEETS(ctx) {
    const user = await ctx.meOr(ctx.params.userId);
    const page = await ctx.x.paginate(`/2/users/${user.id}/liked_tweets`, {
      query: tweetQuery(detailOf(ctx.params, 'standard')),
      want: want(ctx.params, 10, 500),
      pageMin: 5,
      pageMax: 100,
      maxPages: pages(ctx.params),
      paginationToken: ctx.params.paginationToken,
    });
    return { success: true, user, tweets: enrichTweets(page), includes: page.includes, nextToken: page.nextToken };
  },

  // --- Reading posts ---------------------------------------------------------
  async GET_ME(ctx) {
    return { success: true, userProfile: await ctx.me({ fresh: true }) };
  },

  async GET_TWEET(ctx) {
    const tweetId = requireParam(ctx.params, 'tweetId');
    return getTweet(ctx, tweetId, detailOf(ctx.params, 'full'));
  },

  async GET_TWEETS_BY_IDS(ctx) {
    const ids = requireParam(ctx.params, 'tweetIds');
    if (ids.length > 100) throw inputError('GET_TWEETS_BY_IDS takes at most 100 post IDs per run.');
    const res = await ctx.x.request('GET', '/2/tweets', { query: { ids, ...tweetQuery(detailOf(ctx.params, 'standard')) } });
    return { success: true, tweets: enrichTweets(res), includes: res.includes || {}, errors: res.errors || [] };
  },

  async GET_CONVERSATION(ctx) {
    let conversationId = ctx.params.conversationId || ctx.params.tweetId;
    if (!conversationId) throw inputError('tweetId or conversationId is required for GET_CONVERSATION.');
    let rootTweet;
    if (ctx.params.tweetId) {
      rootTweet = (await getTweet(ctx, ctx.params.tweetId, 'full')).tweet;
      conversationId = rootTweet.conversation_id || ctx.params.tweetId;
    }
    const page = await ctx.x.paginate('/2/tweets/search/recent', {
      query: { query: `conversation_id:${conversationId}`, ...tweetQuery(detailOf(ctx.params, 'full')) },
      want: want(ctx.params, 50, 500),
      pageMin: 10,
      pageMax: 100,
      maxPages: pages(ctx.params),
      paginationToken: ctx.params.paginationToken,
      tokenParam: 'next_token',
    });
    return { success: true, conversationId, rootTweet, tweets: enrichTweets(page), includes: page.includes, nextToken: page.nextToken };
  },

  async GET_TIMELINE(ctx) {
    return homeTimeline(ctx);
  },

  async GET_HOME_TIMELINE(ctx) {
    return homeTimeline(ctx);
  },

  async GET_TWEETS(ctx) {
    requireParam(ctx.params, 'userId', 'userId (username or ID)');
    const user = await ctx.user(ctx.params.userId);
    const page = await ctx.x.paginate(`/2/users/${user.id}/tweets`, {
      query: { ...tweetQuery(detailOf(ctx.params, 'full')), ...timeWindow(ctx.params), exclude: excludeList(ctx.params) },
      want: want(ctx.params, 10, 3200),
      pageMin: 5,
      pageMax: 100,
      maxPages: pages(ctx.params),
      paginationToken: ctx.params.paginationToken,
    });
    return { success: true, user, tweets: enrichTweets(page), includes: page.includes, nextToken: page.nextToken };
  },

  async CHECK_MENTIONS(ctx) {
    return mentions(ctx, await ctx.me());
  },

  async GET_MENTIONS(ctx) {
    return mentions(ctx, await ctx.meOr(ctx.params.userId));
  },

  async MONITOR_REPLIES(ctx) {
    const tweetId = requireParam(ctx.params, 'tweetId');
    const page = await ctx.x.paginate('/2/tweets/search/recent', {
      query: { query: `conversation_id:${tweetId}`, ...tweetQuery(detailOf(ctx.params, 'full')) },
      want: want(ctx.params, 20, 500),
      pageMin: 10,
      pageMax: 100,
      maxPages: pages(ctx.params),
      tokenParam: 'next_token',
    });
    const replies = enrichTweets(page).filter((tweet) => tweet.referenced_tweets?.some((ref) => ref.id === tweetId && ref.type === 'replied_to'));
    return { success: true, replies, nextToken: page.nextToken };
  },

  // --- Search ----------------------------------------------------------------
  async SEARCH(ctx) {
    return search(ctx, '/2/tweets/search/recent', 100);
  },

  async ADVANCED_SEARCH(ctx) {
    return search(ctx, '/2/tweets/search/recent', 100);
  },

  async SEARCH_ALL(ctx) {
    return search(ctx, '/2/tweets/search/all', 500);
  },

  async COUNT_POSTS(ctx) {
    requireParam(ctx.params, 'query');
    const query = buildSearchQuery(ctx.params);
    const granularity = ['minute', 'hour', 'day'].includes(ctx.params.granularity) ? ctx.params.granularity : 'hour';
    const res = await ctx.x.request('GET', '/2/tweets/counts/recent', { query: { query, granularity, ...timeWindow(ctx.params) } });
    return { success: true, query, granularity, counts: res.data || [], totalCount: res.meta?.total_tweet_count ?? null };
  },

  // --- Users -----------------------------------------------------------------
  async GET_PROFILE(ctx) {
    requireParam(ctx.params, 'userId', 'userId (username or ID)');
    return { success: true, userProfile: await ctx.user(ctx.params.userId) };
  },

  async GET_USERS(ctx) {
    const identifiers = requireParam(ctx.params, 'userIds', 'userIds (usernames or IDs)');
    if (identifiers.length > 100) throw inputError('GET_USERS takes at most 100 users per run.');
    const ids = identifiers.filter((value) => /^\d+$/.test(value));
    const usernames = identifiers.filter((value) => !/^\d+$/.test(value));
    const users = [];
    const errors = [];
    if (ids.length) {
      const res = await ctx.x.request('GET', '/2/users', { query: { ids, 'user.fields': USER_FIELDS } });
      users.push(...(res.data || []));
      errors.push(...(res.errors || []));
    }
    if (usernames.length) {
      const res = await ctx.x.request('GET', '/2/users/by', { query: { usernames, 'user.fields': USER_FIELDS } });
      users.push(...(res.data || []));
      errors.push(...(res.errors || []));
    }
    return { success: true, users, errors };
  },

  async SEARCH_USERS(ctx) {
    const query = requireParam(ctx.params, 'query');
    const page = await ctx.x.paginate('/2/users/search', {
      query: { query, 'user.fields': USER_FIELDS },
      want: want(ctx.params, 10, 1000),
      pageMin: 1,
      pageMax: 1000,
      maxPages: pages(ctx.params),
      paginationToken: ctx.params.paginationToken,
      tokenParam: 'next_token',
    });
    return { success: true, query, users: page.data, nextToken: page.nextToken };
  },

  async GET_FOLLOWERS(ctx) {
    return userGraph(ctx, 'followers');
  },

  async GET_FOLLOWING(ctx) {
    return userGraph(ctx, 'following');
  },

  async FOLLOW(ctx) {
    requireParam(ctx.params, 'targetUserId', 'targetUserId (username or ID)');
    const me = await ctx.me();
    const target = await ctx.user(ctx.params.targetUserId);
    const response = await ctx.x.request('POST', `/2/users/${me.id}/following`, { json: { target_user_id: target.id } });
    return { success: true, followedUserId: target.id, followedUsername: target.username, response };
  },

  async UNFOLLOW(ctx) {
    requireParam(ctx.params, 'targetUserId', 'targetUserId (username or ID)');
    const me = await ctx.me();
    const target = await ctx.user(ctx.params.targetUserId);
    const response = await ctx.x.request('DELETE', `/2/users/${me.id}/following/${target.id}`);
    return { success: true, unfollowedUserId: target.id, unfollowedUsername: target.username, response };
  },

  async BULK_UNFOLLOW(ctx) {
    const userIds = requireParam(ctx.params, 'userIds', 'userIds (usernames or IDs)');
    if (userIds.length > 100) throw inputError('BULK_UNFOLLOW supports at most 100 users per run.');
    const me = await ctx.me();
    const results = [];
    const errors = [];
    for (const [index, identifier] of userIds.entries()) {
      try {
        const target = await ctx.user(identifier);
        const response = await ctx.x.request('DELETE', `/2/users/${me.id}/following/${target.id}`);
        results.push({ userId: target.id, username: target.username, success: true, response });
      } catch (error) {
        errors.push({ userId: identifier, error: error.message, code: error.code });
        if (error.code === 'X_RATE_LIMITED' || error.code === 'X_CREDITS_EXHAUSTED' || error.code === 'X_SPEND_CAP_REACHED') break;
      }
      if (index < userIds.length - 1) await ctx.sleep(ctx.bulkDelayMs);
    }
    return { success: true, results, errors, summary: { attempted: results.length + errors.length, successful: results.length, failed: errors.length } };
  },

  async GET_BLOCKED(ctx) {
    return relationList(ctx, 'blocking');
  },

  async BLOCK(ctx) {
    return setRelation(ctx, 'blocking', true);
  },

  async UNBLOCK(ctx) {
    return setRelation(ctx, 'blocking', false);
  },

  async GET_MUTED(ctx) {
    return relationList(ctx, 'muting');
  },

  async MUTE(ctx) {
    return setRelation(ctx, 'muting', true);
  },

  async UNMUTE(ctx) {
    return setRelation(ctx, 'muting', false);
  },

  // --- Bookmarks -------------------------------------------------------------
  async GET_BOOKMARKS(ctx) {
    const me = await ctx.me();
    const page = await ctx.x.paginate(`/2/users/${me.id}/bookmarks`, {
      query: tweetQuery(detailOf(ctx.params, 'standard')),
      want: want(ctx.params, 20, 800),
      pageMin: 1,
      pageMax: 100,
      maxPages: pages(ctx.params),
      paginationToken: ctx.params.paginationToken,
    });
    const bookmarks = enrichTweets(page);
    return { success: true, bookmarks, count: bookmarks.length, includes: page.includes, nextToken: page.nextToken };
  },

  async ADD_BOOKMARK(ctx) {
    const ids = ctx.params.tweetIds?.length ? ctx.params.tweetIds : [requireParam(ctx.params, 'tweetId')];
    const me = await ctx.me();
    const json = ids.length === 1 ? { tweet_id: ids[0] } : { tweet_ids: ids };
    if (ctx.params.folderId) json.folder_id = String(ctx.params.folderId);
    const res = await ctx.x.request('POST', `/2/users/${me.id}/bookmarks`, { json });
    const results = Array.isArray(res.data) ? res.data : [{ tweet_id: ids[0], bookmarked: res.data?.bookmarked ?? true }];
    return { success: true, bookmarked: results.every((item) => item.bookmarked !== false), results };
  },

  async REMOVE_BOOKMARK(ctx) {
    const tweetId = requireParam(ctx.params, 'tweetId');
    const me = await ctx.me();
    const res = await ctx.x.request('DELETE', `/2/users/${me.id}/bookmarks/${tweetId}`);
    return { success: true, removedTweetId: tweetId, bookmarked: res.data?.bookmarked ?? false };
  },

  async GET_BOOKMARK_FOLDERS(ctx) {
    const me = await ctx.me();
    const res = await ctx.x.request('GET', `/2/users/${me.id}/bookmarks/folders`);
    return { success: true, folders: res.data || [] };
  },

  async GET_BOOKMARK_FOLDER_POSTS(ctx) {
    const folderId = requireParam(ctx.params, 'folderId');
    const me = await ctx.me();
    const page = await ctx.x.paginate(`/2/users/${me.id}/bookmarks/folders/${encodeURIComponent(folderId)}`, {
      want: want(ctx.params, 20, 800),
      pageMin: 1,
      pageMax: 100,
      maxPages: pages(ctx.params),
      paginationToken: ctx.params.paginationToken,
    });
    const ids = page.data.map((item) => item.id).filter(Boolean);
    if (ctx.params.hydrate !== undefined && !toBool(ctx.params.hydrate)) {
      return { success: true, folderId, tweetIds: ids, nextToken: page.nextToken };
    }
    const bookmarks = [];
    const includes = {};
    for (const batch of chunk(ids, 100)) {
      const res = await ctx.x.request('GET', '/2/tweets', { query: { ids: batch, ...tweetQuery(detailOf(ctx.params, 'standard')) } });
      mergeIncludes(includes, res.includes);
      bookmarks.push(...enrichTweets({ data: res.data || [], includes: res.includes || {} }));
    }
    return { success: true, folderId, bookmarks, tweetIds: ids, includes, nextToken: page.nextToken };
  },

  async CREATE_BOOKMARK_FOLDER(ctx) {
    const name = requireParam(ctx.params, 'name');
    const me = await ctx.me();
    const res = await ctx.x.request('POST', `/2/users/${me.id}/bookmarks/folders`, { json: { name: String(name) } });
    return { success: true, folder: res.data };
  },

  // --- Lists -----------------------------------------------------------------
  async GET_OWNED_LISTS(ctx) {
    return listsOfUser(ctx, 'owned_lists');
  },

  async GET_FOLLOWED_LISTS(ctx) {
    return listsOfUser(ctx, 'followed_lists');
  },

  async GET_PINNED_LISTS(ctx) {
    return listsOfUser(ctx, 'pinned_lists');
  },

  async GET_LIST_MEMBERSHIPS(ctx) {
    return listsOfUser(ctx, 'list_memberships');
  },

  async GET_LIST(ctx) {
    const listId = requireParam(ctx.params, 'listId');
    const res = await ctx.x.request('GET', `/2/lists/${encodeURIComponent(listId)}`, { query: { 'list.fields': LIST_FIELDS } });
    return { success: true, list: res.data };
  },

  async GET_LIST_TWEETS(ctx) {
    const listId = requireParam(ctx.params, 'listId');
    const page = await ctx.x.paginate(`/2/lists/${encodeURIComponent(listId)}/tweets`, {
      query: tweetQuery(detailOf(ctx.params, 'standard')),
      want: want(ctx.params, 20, 800),
      pageMin: 1,
      pageMax: 100,
      maxPages: pages(ctx.params),
      paginationToken: ctx.params.paginationToken,
    });
    return { success: true, listId, tweets: enrichTweets(page), includes: page.includes, nextToken: page.nextToken };
  },

  async GET_LIST_MEMBERS(ctx) {
    return usersOfList(ctx, 'members');
  },

  async GET_LIST_FOLLOWERS(ctx) {
    return usersOfList(ctx, 'followers');
  },

  async CREATE_LIST(ctx) {
    const name = requireParam(ctx.params, 'name');
    const json = { name: String(name) };
    if (ctx.params.description) json.description = String(ctx.params.description);
    if (ctx.params.isPrivate !== undefined && ctx.params.isPrivate !== '') json.private = toBool(ctx.params.isPrivate);
    const res = await ctx.x.request('POST', '/2/lists', { json });
    return { success: true, list: res.data };
  },

  async UPDATE_LIST(ctx) {
    const listId = requireParam(ctx.params, 'listId');
    const json = {};
    if (ctx.params.name) json.name = String(ctx.params.name);
    if (ctx.params.description !== undefined && ctx.params.description !== '') json.description = String(ctx.params.description);
    if (ctx.params.isPrivate !== undefined && ctx.params.isPrivate !== '') json.private = toBool(ctx.params.isPrivate);
    if (!Object.keys(json).length) throw inputError('UPDATE_LIST needs name, description or isPrivate.');
    const res = await ctx.x.request('PUT', `/2/lists/${encodeURIComponent(listId)}`, { json });
    return { success: true, listId, updated: res.data?.updated ?? true };
  },

  async DELETE_LIST(ctx) {
    const listId = requireParam(ctx.params, 'listId');
    const res = await ctx.x.request('DELETE', `/2/lists/${encodeURIComponent(listId)}`);
    return { success: true, listId, deleted: res.data?.deleted ?? true };
  },

  async ADD_LIST_MEMBER(ctx) {
    const listId = requireParam(ctx.params, 'listId');
    requireParam(ctx.params, 'targetUserId', 'targetUserId (username or ID)');
    const userId = await ctx.userIdOf(ctx.params.targetUserId);
    const res = await ctx.x.request('POST', `/2/lists/${encodeURIComponent(listId)}/members`, { json: { user_id: userId } });
    return { success: true, listId, userId, isMember: res.data?.is_member ?? true };
  },

  async REMOVE_LIST_MEMBER(ctx) {
    const listId = requireParam(ctx.params, 'listId');
    requireParam(ctx.params, 'targetUserId', 'targetUserId (username or ID)');
    const userId = await ctx.userIdOf(ctx.params.targetUserId);
    const res = await ctx.x.request('DELETE', `/2/lists/${encodeURIComponent(listId)}/members/${userId}`);
    return { success: true, listId, userId, isMember: res.data?.is_member ?? false };
  },

  async FOLLOW_LIST(ctx) {
    return setListRelation(ctx, 'followed_lists', true, 'following');
  },

  async UNFOLLOW_LIST(ctx) {
    return setListRelation(ctx, 'followed_lists', false, 'following');
  },

  async PIN_LIST(ctx) {
    return setListRelation(ctx, 'pinned_lists', true, 'pinned');
  },

  async UNPIN_LIST(ctx) {
    return setListRelation(ctx, 'pinned_lists', false, 'pinned');
  },

  // --- Direct messages -------------------------------------------------------
  async GET_DM_EVENTS(ctx) {
    const eventTypes = toList(ctx.params.eventTypes);
    const page = await ctx.x.paginate('/2/dm_events', {
      query: { 'dm_event.fields': DM_EVENT_FIELDS, event_types: eventTypes.length ? eventTypes : undefined },
      want: want(ctx.params, 20, 500),
      pageMin: 1,
      pageMax: 100,
      maxPages: pages(ctx.params),
      paginationToken: ctx.params.paginationToken,
    });
    return { success: true, events: page.data, nextToken: page.nextToken };
  },

  async GET_DM_CONVERSATION(ctx) {
    let apiPath;
    if (ctx.params.dmConversationId) {
      apiPath = `/2/dm_conversations/${encodeURIComponent(ctx.params.dmConversationId)}/dm_events`;
    } else {
      requireParam(ctx.params, 'targetUserId', 'targetUserId (username or ID) or dmConversationId');
      apiPath = `/2/dm_conversations/with/${await ctx.userIdOf(ctx.params.targetUserId)}/dm_events`;
    }
    const page = await ctx.x.paginate(apiPath, {
      query: { 'dm_event.fields': DM_EVENT_FIELDS },
      want: want(ctx.params, 20, 500),
      pageMin: 1,
      pageMax: 100,
      maxPages: pages(ctx.params),
      paginationToken: ctx.params.paginationToken,
    });
    return { success: true, events: page.data, nextToken: page.nextToken };
  },

  async SEND_DM(ctx) {
    requireParam(ctx.params, 'targetUserId', 'targetUserId (username or ID)');
    const message = dmMessage(ctx.params);
    const participantId = await ctx.userIdOf(ctx.params.targetUserId);
    const res = await ctx.x.request('POST', `/2/dm_conversations/with/${participantId}/messages`, { json: message });
    return { success: true, dmConversationId: res.data?.dm_conversation_id, dmEventId: res.data?.dm_event_id, recipientId: participantId };
  },

  async SEND_DM_TO_CONVERSATION(ctx) {
    const conversationId = requireParam(ctx.params, 'dmConversationId');
    const message = dmMessage(ctx.params);
    const res = await ctx.x.request('POST', `/2/dm_conversations/${encodeURIComponent(conversationId)}/messages`, { json: message });
    return { success: true, dmConversationId: res.data?.dm_conversation_id || conversationId, dmEventId: res.data?.dm_event_id };
  },

  async CREATE_GROUP_DM(ctx) {
    const identifiers = requireParam(ctx.params, 'userIds', 'userIds (usernames or IDs)');
    if (identifiers.length < 2) throw inputError('CREATE_GROUP_DM needs at least 2 other participants.');
    const message = dmMessage(ctx.params);
    const participantIds = [];
    for (const identifier of identifiers) participantIds.push(await ctx.userIdOf(identifier));
    const res = await ctx.x.request('POST', '/2/dm_conversations', { json: { conversation_type: 'Group', participant_ids: participantIds, message } });
    return { success: true, dmConversationId: res.data?.dm_conversation_id, dmEventId: res.data?.dm_event_id, participantIds };
  },

  async DELETE_DM(ctx) {
    const eventId = requireParam(ctx.params, 'dmEventId');
    const res = await ctx.x.request('DELETE', `/2/dm_events/${encodeURIComponent(eventId)}`);
    return { success: true, dmEventId: eventId, deleted: res.data?.deleted ?? true };
  },

  // --- Discovery -------------------------------------------------------------
  async SEARCH_SPACES(ctx) {
    const query = requireParam(ctx.params, 'query');
    const state = ['live', 'scheduled', 'all'].includes(ctx.params.spaceState) ? ctx.params.spaceState : 'all';
    const res = await ctx.x.request('GET', '/2/spaces/search', { query: { query, state, max_results: want(ctx.params, 10, 100), 'space.fields': SPACE_FIELDS } });
    return { success: true, query, spaces: res.data || [] };
  },

  async GET_SPACE(ctx) {
    const spaceId = requireParam(ctx.params, 'spaceId');
    const res = await ctx.x.request('GET', `/2/spaces/${encodeURIComponent(spaceId)}`, { query: { 'space.fields': SPACE_FIELDS } });
    return { success: true, space: res.data };
  },

  async GET_SPACES_BY_CREATOR(ctx) {
    const identifiers = requireParam(ctx.params, 'userIds', 'userIds (usernames or IDs)');
    const userIds = [];
    for (const identifier of identifiers.slice(0, 100)) userIds.push(await ctx.userIdOf(identifier));
    const res = await ctx.x.request('GET', '/2/spaces/by/creator_ids', { query: { user_ids: userIds, 'space.fields': SPACE_FIELDS } });
    return { success: true, spaces: res.data || [] };
  },

  async GET_TRENDS(ctx) {
    const woeid = Math.floor(Number(ctx.params.woeid || 1));
    if (!(woeid > 0)) throw inputError('woeid must be a positive number (1 = worldwide).');
    const maxTrends = Math.max(1, Math.min(50, Math.floor(Number(ctx.params.maxResults || 20))));
    const res = await ctx.x.request('GET', `/2/trends/by/woeid/${woeid}`, { query: { max_trends: maxTrends, 'trend.fields': 'trend_name,tweet_count' } });
    return { success: true, woeid, location: res.meta?.location || null, trends: res.data || [] };
  },

  async GET_TREND_LOCATIONS(ctx) {
    const res = await ctx.x.request('GET', '/2/trends/locations');
    const filter = String(ctx.params.query || '').trim().toLowerCase();
    const locations = (res.data || []).filter((place) => !filter || `${place.name} ${place.country}`.toLowerCase().includes(filter));
    return { success: true, locations };
  },

  async GET_PERSONALIZED_TRENDS(ctx) {
    const res = await ctx.x.request('GET', '/2/users/personalized_trends', { query: { 'personalized_trend.fields': 'category,post_count,trend_name,trending_since' } });
    return { success: true, trends: res.data || [] };
  },

  async SEARCH_NEWS(ctx) {
    const query = requireParam(ctx.params, 'query');
    const res = await ctx.x.request('GET', '/2/news/search', {
      query: { query, max_results: want(ctx.params, 10, 100), max_age_hours: ctx.params.maxAgeHours, 'news.fields': NEWS_FIELDS },
    });
    return { success: true, query, news: res.data || [] };
  },

  async GET_NEWS(ctx) {
    const newsId = requireParam(ctx.params, 'newsId');
    const res = await ctx.x.request('GET', `/2/news/${encodeURIComponent(newsId)}`, { query: { 'news.fields': NEWS_FIELDS } });
    return { success: true, news: res.data };
  },

  async SEARCH_COMMUNITIES(ctx) {
    const query = requireParam(ctx.params, 'query');
    const page = await ctx.x.paginate('/2/communities/search', {
      query: { query, 'community.fields': COMMUNITY_FIELDS },
      want: want(ctx.params, 10, 500),
      pageMin: 10,
      pageMax: 100,
      maxPages: pages(ctx.params),
      paginationToken: ctx.params.paginationToken,
      tokenParam: 'next_token',
    });
    return { success: true, query, communities: page.data, nextToken: page.nextToken };
  },

  async GET_COMMUNITY(ctx) {
    const communityId = requireParam(ctx.params, 'communityId');
    const res = await ctx.x.request('GET', `/2/communities/${encodeURIComponent(communityId)}`, { query: { 'community.fields': COMMUNITY_FIELDS } });
    return { success: true, community: res.data };
  },

  // --- Account and anything else ---------------------------------------------
  async GET_CREDITS(ctx) {
    const res = await ctx.x.request('GET', '/2/usage/credits');
    const data = res.data || {};
    return {
      success: true,
      credits: {
        totalBalance: data.total_balance ?? null,
        prepaidBalance: data.prepaid_balance ?? null,
        freeBalance: data.free_balance ?? null,
        freeGrants: data.free_grants || [],
      },
    };
  },

  async API_REQUEST(ctx) {
    const method = String(ctx.params.method || 'GET').toUpperCase();
    if (!['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) throw inputError('method must be GET, POST, PUT, DELETE or PATCH.');
    const apiPath = assertApiPath(String(requireParam(ctx.params, 'path')).trim());
    const query = toObject(ctx.params.queryParams, 'queryParams');
    const json = toObject(ctx.params.body, 'body');
    const data = await ctx.x.request(method, apiPath, { query, json });
    return { success: true, method, path: apiPath, data };
  },
};

// ---------------------------------------------------------------------------
// Shared action bodies
// ---------------------------------------------------------------------------

function toThread(value, splitText = false) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  const text = String(value || '');
  if (text.trim().startsWith('[')) return toList(text);
  // Posts are separated by a line of ---; a thread given as plain lines (no ---) splits per line.
  const separatedByRules = splitText || /\r?\n-{3,}\s*\r?\n/.test(text);
  return text
    .split(separatedByRules ? /\r?\n-{3,}\s*\r?\n/ : /\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function excludeList(params) {
  const exclude = [];
  if (toBool(params.excludeRetweets)) exclude.push('retweets');
  if (toBool(params.excludeReplies)) exclude.push('replies');
  return exclude.length ? exclude : undefined;
}

async function getTweet(ctx, tweetId, detail) {
  const res = await ctx.x.request('GET', `/2/tweets/${tweetId}`, { query: tweetQuery(detail) });
  if (!res.data) {
    const detailText = res.errors?.[0]?.detail || res.errors?.[0]?.title || 'no such post';
    throw new XApiError(`Post not found: ${tweetId} (${detailText}).`, { code: 'X_NOT_FOUND', status: 404, detail: detailText });
  }
  const [tweet] = enrichTweets({ data: [res.data], includes: res.includes || {} });
  return { success: true, tweet, includes: res.includes || {} };
}

async function homeTimeline(ctx) {
  const user = await ctx.meOr(ctx.params.userId);
  const page = await ctx.x.paginate(`/2/users/${user.id}/timelines/reverse_chronological`, {
    query: { ...tweetQuery(detailOf(ctx.params, 'full')), ...timeWindow(ctx.params), exclude: excludeList(ctx.params) },
    want: want(ctx.params, 10, 800),
    pageMin: 1,
    pageMax: 100,
    maxPages: pages(ctx.params),
    paginationToken: ctx.params.paginationToken,
  });
  return { success: true, user, timeline: enrichTweets(page), includes: page.includes, nextToken: page.nextToken };
}

async function mentions(ctx, user) {
  const page = await ctx.x.paginate(`/2/users/${user.id}/mentions`, {
    query: { ...tweetQuery(detailOf(ctx.params, 'full')), ...timeWindow(ctx.params) },
    want: want(ctx.params, 10, 800),
    pageMin: 5,
    pageMax: 100,
    maxPages: pages(ctx.params),
    paginationToken: ctx.params.paginationToken,
  });
  return { success: true, user, mentions: enrichTweets(page), includes: page.includes, nextToken: page.nextToken };
}

async function search(ctx, apiPath, pageMax) {
  requireParam(ctx.params, 'query');
  const query = buildSearchQuery(ctx.params);
  const extra = { ...timeWindow(ctx.params) };
  if (ctx.params.sortOrder) extra.sort_order = String(ctx.params.sortOrder).toLowerCase();
  const page = await ctx.x.paginate(apiPath, {
    query: { query, ...tweetQuery(detailOf(ctx.params, 'full')), ...extra },
    want: want(ctx.params, 10, 1000),
    pageMin: 10,
    pageMax,
    maxPages: pages(ctx.params),
    paginationToken: ctx.params.paginationToken,
    tokenParam: 'next_token',
  });
  return { success: true, query, searchResults: enrichTweets(page), includes: page.includes, nextToken: page.nextToken };
}

async function setHidden(ctx, hidden) {
  const tweetId = requireParam(ctx.params, 'tweetId');
  const res = await ctx.x.request('PUT', `/2/tweets/${tweetId}/hidden`, { json: { hidden } });
  return { success: true, tweetId, hidden: res.data?.hidden ?? hidden };
}

async function setAltText(ctx, mediaId, altText) {
  const text = String(altText);
  if (text.length > 1000) throw inputError('altText must be 1000 characters or fewer.');
  await ctx.x.request('POST', '/2/media/metadata', { json: { id: String(mediaId), metadata: { alt_text: { text } } } });
}

async function usersOfTweet(ctx, relation) {
  const tweetId = requireParam(ctx.params, 'tweetId');
  const page = await ctx.x.paginate(`/2/tweets/${tweetId}/${relation}`, {
    query: { 'user.fields': USER_FIELDS },
    want: want(ctx.params, 20, 1000),
    pageMin: 1,
    pageMax: 100,
    maxPages: pages(ctx.params),
    paginationToken: ctx.params.paginationToken,
  });
  return { success: true, tweetId, users: page.data, nextToken: page.nextToken };
}

async function userGraph(ctx, relation) {
  const user = await ctx.meOr(ctx.params.userId);
  const page = await ctx.x.paginate(`/2/users/${user.id}/${relation}`, {
    query: { 'user.fields': USER_FIELDS },
    want: want(ctx.params, 100, 5000),
    pageMin: 1,
    pageMax: 1000,
    maxPages: pages(ctx.params),
    paginationToken: ctx.params.paginationToken,
  });
  return { success: true, user, users: page.data, nextToken: page.nextToken };
}

async function relationList(ctx, relation) {
  const me = await ctx.me();
  const page = await ctx.x.paginate(`/2/users/${me.id}/${relation}`, {
    query: { 'user.fields': USER_FIELDS },
    want: want(ctx.params, 100, 5000),
    pageMin: 1,
    pageMax: 1000,
    maxPages: pages(ctx.params),
    paginationToken: ctx.params.paginationToken,
  });
  return { success: true, users: page.data, nextToken: page.nextToken };
}

async function setRelation(ctx, relation, on) {
  requireParam(ctx.params, 'targetUserId', 'targetUserId (username or ID)');
  const me = await ctx.me();
  const targetUserId = await ctx.userIdOf(ctx.params.targetUserId);
  const res = on
    ? await ctx.x.request('POST', `/2/users/${me.id}/${relation}`, { json: { target_user_id: targetUserId } })
    : await ctx.x.request('DELETE', `/2/users/${me.id}/${relation}/${targetUserId}`);
  return { success: true, targetUserId, [relation]: res.data?.[relation] ?? on };
}

async function listsOfUser(ctx, relation) {
  const user = await ctx.meOr(ctx.params.userId);
  if (relation === 'pinned_lists') {
    const res = await ctx.x.request('GET', `/2/users/${user.id}/pinned_lists`, { query: { 'list.fields': LIST_FIELDS } });
    return { success: true, user, lists: res.data || [], nextToken: null };
  }
  const page = await ctx.x.paginate(`/2/users/${user.id}/${relation}`, {
    query: { 'list.fields': LIST_FIELDS },
    want: want(ctx.params, 100, 1000),
    pageMin: 1,
    pageMax: 100,
    maxPages: pages(ctx.params),
    paginationToken: ctx.params.paginationToken,
  });
  return { success: true, user, lists: page.data, nextToken: page.nextToken };
}

async function usersOfList(ctx, relation) {
  const listId = requireParam(ctx.params, 'listId');
  const page = await ctx.x.paginate(`/2/lists/${encodeURIComponent(listId)}/${relation}`, {
    query: { 'user.fields': USER_FIELDS },
    want: want(ctx.params, 100, 5000),
    pageMin: 1,
    pageMax: 100,
    maxPages: pages(ctx.params),
    paginationToken: ctx.params.paginationToken,
  });
  return { success: true, listId, users: page.data, nextToken: page.nextToken };
}

async function setListRelation(ctx, relation, on, resultKey) {
  const listId = requireParam(ctx.params, 'listId');
  const me = await ctx.me();
  const res = on
    ? await ctx.x.request('POST', `/2/users/${me.id}/${relation}`, { json: { list_id: String(listId) } })
    : await ctx.x.request('DELETE', `/2/users/${me.id}/${relation}/${encodeURIComponent(listId)}`);
  return { success: true, listId, [resultKey]: res.data?.[resultKey] ?? on };
}

// ---------------------------------------------------------------------------
// Tool
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class TwitterAPI {
  constructor() {
    this.name = 'twitter-api';
    // Overridable for tests.
    this.fetchImpl = undefined;
    this.lookup = undefined;
    this.sleep = sleep;
    this.bulkDelayMs = 1000;
    this.meCache = new Map();
  }

  /** Action names this tool handles, in manifest order. */
  get actions() {
    return Object.keys(ACTIONS);
  }

  async execute(params = {}, inputData, workflowEngine) {
    const action = String(params?.action || '').trim().toUpperCase();
    try {
      if (!action) throw inputError('action is required.');
      const handler = ACTIONS[action];
      if (!handler) throw inputError(`Unsupported action: ${params.action}`);
      const token = params.__auth?.token;
      if (!token) {
        return { success: false, code: 'CONNECTION_REQUIRED', error: 'Connect X in Settings → Connections, then run this again.' };
      }
      const normalized = normalize({ ...params, action });
      return await handler(this.context(token, normalized));
    } catch (error) {
      if (error instanceof XApiError) {
        const scope = SCOPE_OF_ACTION[action];
        if (scope && error.code === 'X_FORBIDDEN') {
          error.code = 'X_SCOPE_MISSING';
          error.message = `X refused ${action} (${error.detail || 'Forbidden'}). It needs the X permission ${scope}; a connection made before AGNT asked for it does not have it. Reconnect X in Settings → Connections, then run this again.`;
        }
        console.error(`[twitter-api] ${action || 'no action'} failed: ${error.code}${error.status ? ` (HTTP ${error.status})` : ''}`);
        const result = { success: false, error: error.message, code: error.code };
        if (error.status) result.status = error.status;
        if (error.retryAt) result.retryAt = error.retryAt;
        return result;
      }
      console.error(`[twitter-api] ${action || 'no action'} failed: ${error?.message || error}`);
      return { success: false, error: error?.message || String(error) };
    }
  }

  context(token, params) {
    const x = createXClient(token, { fetchImpl: this.fetchImpl });
    const cacheKey = crypto.createHash('sha256').update(token).digest('hex');
    const tool = this;

    async function me({ fresh = false } = {}) {
      const cached = tool.meCache.get(cacheKey);
      if (!fresh && cached && Date.now() - cached.at < ME_CACHE_TTL_MS) return cached.user;
      const res = await x.request('GET', '/2/users/me', { query: { 'user.fields': USER_FIELDS } });
      if (!res.data) throw new XApiError('X did not return the connected account.', { code: 'X_API_ERROR' });
      tool.meCache.set(cacheKey, { user: res.data, at: Date.now() });
      return res.data;
    }

    async function user(identifier) {
      const value = normalizeUsername(identifier);
      if (!value) throw inputError('A username or user ID is required.');
      const res = /^\d+$/.test(value)
        ? await x.request('GET', `/2/users/${value}`, { query: { 'user.fields': USER_FIELDS } })
        : await x.request('GET', `/2/users/by/username/${encodeURIComponent(value)}`, { query: { 'user.fields': USER_FIELDS } });
      if (!res.data) throw new XApiError(`User not found: ${identifier}`, { code: 'X_NOT_FOUND', status: 404 });
      return res.data;
    }

    async function userIdOf(identifier) {
      const value = normalizeUsername(identifier);
      return /^\d+$/.test(value) ? value : (await user(value)).id;
    }

    return {
      params,
      x,
      me,
      user,
      userIdOf,
      meOr: (identifier) => (identifier ? user(identifier) : me()),
      fetchImpl: this.fetchImpl,
      lookup: this.lookup,
      sleep: this.sleep,
      bulkDelayMs: this.bulkDelayMs,
    };
  }
}

export default new TwitterAPI();
