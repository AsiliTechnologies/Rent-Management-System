'use strict';

/** Inline reference to a symbol in /icons.svg, using the shared .icon style. */
function icon(name, className = '') {
  const safeName = String(name || '').replace(/[^a-z0-9-]/gi, '');
  const safeClass = String(className || '').replace(/[^a-z0-9 _-]/gi, '');
  return `<svg class="icon${safeClass ? ` ${safeClass}` : ''}" aria-hidden="true" focusable="false"><use href="/icons.svg#${safeName}"></use></svg>`;
}

module.exports = { icon };
