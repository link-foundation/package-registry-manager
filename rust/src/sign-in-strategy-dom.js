(() => {
    const visible = (element) => {
      if (element.disabled || element.getAttribute('aria-disabled') === 'true') return false;
      if (element.closest('[hidden], [aria-hidden="true"]')) return false;
      if (element.getClientRects().length === 0) return false;
      const style = getComputedStyle(element);
      return style.display !== 'none' && style.visibility !== 'hidden';
    };
    const label = (element) => [element.innerText, element.value, element.getAttribute('aria-label'), element.getAttribute('title')].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    const candidates = Array.from(document.querySelectorAll('button, a, input[type="button"], input[type="submit"], [role="button"]')).filter(visible);
    const passkeyCandidate = candidates.find((element) => {
      const text = label(element);
      const named = /\b(?:passkey|pass\s*key|security\s+key|touch\s+id|face\s+id|windows\s+hello)\b/i.test(text);
      const action = /\b(?:sign|log)\s*in\b|\buse\b|\bcontinue\b/i.test(text);
      const management = /\b(?:create|add|register|set\s*up|manage|delete|remove|rename)\b/i.test(text);
      const device = /\b(?:use|sign\s*in\s*with|log\s*in\s*with|continue\s*with)\b.*\b(?:this\s+device|your\s+device|a\s+device|device|security\s+key)\b/i.test(text);
      return (named && (action || !management)) || device;
    });
    const githubCandidate = __PRM_GITHUB__ ? candidates.find((element) => {
      const text = label(element);
      if (!/\bgithub\b/i.test(text)) return false;
      const action = /(?:\b(?:continue|sign|log)\s*(?:in|up)?\s*(?:with|using|via)\s+(?:your\s+)?github\b)|(?:\bgithub\b.*\b(?:sign\s*in|log\s*in|login|oauth)\b)/i.test(text);
      const button = element.matches('button, input[type="button"], input[type="submit"], [role="button"]') && /^github$/i.test(text) && Boolean(element.closest('form'));
      if (action || button) return true;
      const link = element.closest?.('a[href]');
      if (!link) return false;
      try {
        const url = new URL(link.href, location.href);
        return url.hostname === 'github.com' && /^\/(?:login|session|signup|join)(?:\/|$)/i.test(url.pathname);
      } catch {
        return false;
      }
    }) : null;
    document.querySelectorAll('[data-prm-sign-in-strategy]').forEach((element) => element.removeAttribute('data-prm-sign-in-strategy'));
    const tag = (name, element) => {
      if (!element) return null;
      element.setAttribute('data-prm-sign-in-strategy', name);
      return '[data-prm-sign-in-strategy="' + name + '"]';
    };
    return {
      url: location.href,
      passkey: tag('passkey', passkeyCandidate),
      github: tag('github', githubCandidate),
      form: Boolean(document.querySelector('input[type="password"]')),
    };
  })()
