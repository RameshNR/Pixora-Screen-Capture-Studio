import { useEffect, useState } from 'react';

/**
 * What Pixora can do on a page:
 * - `full`: everything (the page can be scripted).
 * - `visible`: only a picture of what is on screen. Chrome's own pages (chrome://settings, new tab,
 *   about:, view-source:) can be captured once the popup is opened on them, but not scripted, so
 *   Full Page, Selected Area, Flow Capture and tab recording do not work there.
 * - `none`: nothing on the page itself (the Web Store and other extensions' pages).
 */
export type PageAccess = 'full' | 'visible' | 'none';

export interface ActiveTabInfo {
  tab: chrome.tabs.Tab | null;
  /** True only when every capture works on the page (it can be scripted). */
  capturable: boolean;
  access: PageAccess;
  loading: boolean;
}

const NO_ACCESS = [/^https:\/\/chromewebstore\.google\.com/, /^https:\/\/chrome\.google\.com\/webstore/, /^https:\/\/microsoftedge\.microsoft\.com\/addons/];
const VISIBLE_ONLY = [/^chrome:\/\//, /^edge:\/\//, /^brave:\/\//, /^about:/, /^view-source:/, /^devtools:\/\//, /^chrome-search:\/\//, /^chrome-untrusted:\/\//];

export function pageAccess(url: string | undefined, ownOrigin = typeof chrome !== 'undefined' ? chrome.runtime?.getURL?.('') : undefined): PageAccess {
  if (!url) return 'full'; // URL hidden → we cannot know; let the capture try and report errors.
  if (NO_ACCESS.some((r) => r.test(url))) return 'none';
  if (url.startsWith('chrome-extension://')) return ownOrigin && url.startsWith(ownOrigin) ? 'visible' : 'none';
  if (VISIBLE_ONLY.some((r) => r.test(url))) return 'visible';
  return 'full';
}

export function isRestrictedUrl(url: string | undefined): boolean {
  return pageAccess(url) !== 'full';
}

export function useActiveTab(): ActiveTabInfo {
  const [info, setInfo] = useState<ActiveTabInfo>({ tab: null, capturable: true, access: 'full', loading: true });
  useEffect(() => {
    void chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
      const access = tab ? pageAccess(tab.url) : 'none';
      setInfo({ tab: tab ?? null, capturable: access === 'full', access, loading: false });
    });
  }, []);
  return info;
}
