import { describe, expect, it } from 'vitest';
import { scrubReflexText, containsSensitiveText } from './ReflexScrubber.js';

describe('ReflexScrubber', () => {
  it('redacts sensitive patterns', () => {
    const cleaned = scrubReflexText('call with sk-abcdefghijklmnopqrstuvwxyz and dev@example.com');
    expect(cleaned).toContain('[REDACTED_KEY]');
    expect(cleaned).toContain('[EMAIL]');
    expect(cleaned).not.toContain('dev@example.com');
  });
});

describe('containsSensitiveText', () => {
  it('is true exactly when redaction would change the text', () => {
    expect(containsSensitiveText('write to dev@example.com about the invoice')).toBe(true);
    expect(containsSensitiveText('What is our refund policy for annual plans?')).toBe(false);
    expect(containsSensitiveText('two  spaces\nand a line break')).toBe(false);
    expect(containsSensitiveText(null)).toBe(false);
  });
});
