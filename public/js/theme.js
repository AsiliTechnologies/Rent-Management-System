(function () {
  'use strict';

  // Set the theme before the page paints so dark mode does not flash.
  var theme = null;
  try { theme = localStorage.getItem('rent-theme'); } catch (e) {}
  if (theme !== 'dark' && theme !== 'light') {
    theme = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  document.documentElement.setAttribute('data-theme', theme);
})();
