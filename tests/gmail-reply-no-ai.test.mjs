import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';

const app = readFileSync(new URL('../app/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../app/index.html', import.meta.url), 'utf8');

test('Gmail reply reader retains preview and manual send but does not pass messages to AI', () => {
  const section = app.slice(app.indexOf('const replyEditorStatus'), app.indexOf('const followupDraftPrefix'));
  assert.match(section, /action: "open_reply"/);
  assert.match(section, /action: "send_reply"/);
  assert.doesNotMatch(section, /smart-reply|replyGenerate|replyBody:\s*context\.body/);
  assert.doesNotMatch(html, /id="reply-generate"/);
  assert.match(html, /id="reply-send"/);
});
