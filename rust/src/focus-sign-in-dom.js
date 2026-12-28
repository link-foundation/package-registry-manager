(() => {
  const password = document.querySelector('input[type=password],input[type=email],input[name=loginfmt],input[autocomplete=username]');
  if (!password) return 'missing';
  password.focus();
  return 'focused';
})()
