(() => {
  const action = '__PRM_ACTION__';
  if (action === 'cooldown') {
    const box = document.querySelector('#cooldownOptin_didOptForCooldown');
    if (!box || box.disabled) return 'missing';
    if (!box.checked) box.click();
    return box.checked ? 'clicked' : 'missing';
  }
  const key = action === 'key';
  const password = document.querySelector('input[type=password]');
  if (!key && !(password && password.matches(':autofill') && password.form?.checkValidity())) return 'missing';
  const label = key
    ? /^(?:use|authenticate with|continue with|sign in with|log in with)\s+(?:a\s+|your\s+|this\s+)?(?:security key|passkey|touch id|device)$/i
    : /^(?:sign in|log in|continue)$/i;
  const buttons = (key ? document : password.form)
    ?.querySelectorAll('button, input[type=submit], a[role=button]') ?? [];
  const button = Array.from(buttons).find((candidate) =>
    label.test((candidate.innerText || candidate.value || candidate.getAttribute('aria-label') || '').trim())
    && !candidate.matches(':disabled') && candidate.getClientRects().length > 0);
  if (!button) return 'missing';
  button.click();
  return 'clicked';
})()
