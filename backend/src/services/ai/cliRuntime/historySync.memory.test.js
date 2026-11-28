import { describe, it, expect } from 'vitest';
import { skeletonOf, planSync } from './historySync.js';
import { buildMemoryDigest, stripMemoryDigest } from '../../../utils/memoryDigest.js';

const user = (content) => ({ role: 'user', content });
const assistant = (content) => ({ role: 'assistant', content });
const packet = buildMemoryDigest([{ id: 'm1', memory_type: 'fact', content: 'prefers short answers' }]).text;

describe('history sync with task memory', () => {
  it('strips exactly the memory packet', () => {
    expect(packet).not.toBe('');
    expect(stripMemoryDigest(`find the file${packet}`)).toBe('find the file');
    expect(stripMemoryDigest(`a${packet}\nb${packet}`)).toBe('a\nb');
    expect(stripMemoryDigest('no packet here')).toBe('no packet here');
  });

  it('knows a stored message as the one sent with memory, in either content shape', () => {
    expect(skeletonOf(user(`find the file${packet}`))).toBe(skeletonOf(user('find the file')));
    expect(skeletonOf(user([{ type: 'text', text: 'find the file' }, { type: 'text', text: packet }]))).toBe(skeletonOf(user('find the file')));
  });

  it('continues the session on the next turn after a memory-carrying turn', () => {
    const sent = [user(`write the blog${packet}`), assistant('Here is the blog.')];
    const state = { skeletons: sent.map(skeletonOf), outstanding: [] };
    const stored = [user('write the blog'), assistant('Here is the blog.'), user(`now add images${packet}`)];
    expect(planSync(state, stored)).toEqual({ mode: 'turn', messages: [stored[2]] });
  });
});
