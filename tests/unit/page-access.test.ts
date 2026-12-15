import { describe, expect, it } from 'vitest';
import { pageAccess } from '@/popup/hooks/useActiveTab';

const own = 'chrome-extension://pixora/';

describe('pageAccess', () => {
  it('allows everything on ordinary pages', () => {
    expect(pageAccess('https://example.com/a', own)).toBe('full');
    expect(pageAccess(undefined, own)).toBe('full');
  });
  it('allows only the visible part on Chrome’s own pages and Pixora’s pages', () => {
    for (const url of ['chrome://settings/', 'chrome://newtab/', 'about:blank', 'view-source:https://a.com', 'edge://settings', `${own}editor.html`]) {
      expect(pageAccess(url, own)).toBe('visible');
    }
  });
  it('allows nothing on the Web Store and other extensions’ pages', () => {
    expect(pageAccess('https://chromewebstore.google.com/detail/x', own)).toBe('none');
    expect(pageAccess('https://chrome.google.com/webstore/detail/x', own)).toBe('none');
    expect(pageAccess('chrome-extension://other/page.html', own)).toBe('none');
  });
});
