(() => {
  const password = document.querySelector('input[type=password]');
  if (!password) return 'missing';
  password.focus();
  return 'focused';
})()
