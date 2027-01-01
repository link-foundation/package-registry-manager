(() => {

  const credentials = globalThis.navigator?.credentials;
  if (credentials && !globalThis.__prmKey && location.hostname === 'www.npmjs.com') {
    const tracker = { state: 'idle', serial: 0 };
    const get = credentials.get;
    try {
      credentials.get = function (...args) {
        if (!args[0]?.publicKey) return get.apply(this,args);
        const serial = ++tracker.serial;
        tracker.state = 'active';
        const finish = state => { if (tracker.serial === serial) tracker.state = state; };
        try {
          const result = get.apply(this,args);
          result.then(() => finish('completed'), () => finish('rejected'));
          return result;
        } catch (error) { finish('rejected'); throw error; }
      };
      globalThis.__prmKey = tracker;
    } catch { /* Observation is optional on locked-down browsers. */ }
  }

  const text = document.body ? document.body.innerText : '';
  if (/(?:passkey|security key|webauthn|authentication).{0,60}(?:cancelled|canceled)/i.test(text)) return { failure: 'authentication cancelled' };

  const challengeText = document.body?.innerText ?? '';
  const interactive = /verify (?:that )?(?:you are|you're) (?:a )?human|enable javascript and cookies to continue/i.test(challengeText) ||
    Boolean(document.querySelector('iframe[src*="challenges.cloudflare.com"]')?.getClientRects?.().length);
  const challenge =
    ["iframe[src*=\"challenges.cloudflare.com\"]","#challenge-form","#challenge-stage","#cf-challenge-running","#cf-please-wait","#challenge-error-text","input[name=\"cf-turnstile-response\"]",".cf-browser-verification"].some((selector) => document.querySelector(selector)) ||
    /performing security verification|verif(?:y|ies|ying) (?:that )?(?:you are|you're) (?:a )?human|verif(?:y|ies|ying) you are not a bot|checking your browser|just a moment|enable javascript and cookies to continue|attention required/i.test(challengeText);

  const failure = /something went wrong/i.test(text)
    ? 'the approval page reported Something went wrong'
    : /invalid or expired|\binvalid (?:approval|link|session|token)\b|\bexpired\b/i.test(text)
      ? 'the approval page reported an expired or invalid link'
      : '';
  const label = (element) => (element.innerText || element.value || element.getAttribute('aria-label') || '').trim();
  const shown = (element) => Boolean(element) && !element.disabled && element.getClientRects().length > 0;
  const buttons = Array.from(document.querySelectorAll('button, input[type=submit], a[role=button]'));
  const key = buttons.find((button) => /^(?:use|authenticate with|continue with|sign in with|log in with)\s+(?:a\s+|your\s+|this\s+)?(?:security key|passkey|touch id|device)$/i.test(label(button)) && shown(button));
  const submit = buttons.find((button) => /^(?:sign in|log in|continue)$/i.test(label(button)) && shown(button));
  const password = document.querySelector('input[type=password]');
  const box = document.querySelector('#cooldownOptin_didOptForCooldown');
  const boxRect = box ? box.getBoundingClientRect() : null;
  const passwordRect = password ? password.getBoundingClientRect() : null;
  return JSON.stringify({
    url: location.href,
    failure,
    challenge, interactive,
    webauthn:globalThis.__prmKey?.state,serial:globalThis.__prmKey?.serial,
    dismissed: /(?:passkey|security key|webauthn|authentication).{0,60}(?:dismissed|failed to start|could not start|notallowederror)/i.test(text), key: Boolean(key),
    keyLabel: key ? label(key) : '',
    submit: Boolean(submit),
    filled: Boolean(password && password.value.length > 0),
    cooldown: box ? box.checked : null,
    passwordBox: passwordRect && passwordRect.width > 0
      ? { x: passwordRect.x, y: passwordRect.y, width: passwordRect.width, height: passwordRect.height }
      : null,
    cooldownBox: boxRect && boxRect.width > 0
      ? { x: boxRect.x, y: boxRect.y, width: boxRect.width, height: boxRect.height }
      : null,
  });
})()
