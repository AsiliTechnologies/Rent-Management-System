(function () {
  'use strict';

  var body = document.body;
  var sidebar = document.getElementById('sidebar');
  var navToggle = document.querySelector('[data-nav-toggle]');
  var navScrim = document.querySelector('[data-nav-close]');
  var lastFocused = null;

  function isMobileNav() {
    return window.matchMedia('(max-width: 1024px)').matches;
  }

  function setNav(open, restoreFocus) {
    if (!sidebar || !navToggle) return;
    if (open) lastFocused = document.activeElement;
    body.classList.toggle('nav-open', open);
    navToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      var first = sidebar.querySelector('a, button');
      if (first) first.focus({ preventScroll: true });
    } else if (restoreFocus && lastFocused && typeof lastFocused.focus === 'function') {
      lastFocused.focus({ preventScroll: true });
    }
  }

  if (navToggle) {
    navToggle.addEventListener('click', function () {
      setNav(!body.classList.contains('nav-open'), true);
    });
  }
  if (navScrim) navScrim.addEventListener('click', function () { setNav(false, true); });

  if (sidebar) {
    sidebar.addEventListener('click', function (event) {
      var link = event.target.closest('a');
      if (link && isMobileNav() && body.classList.contains('nav-open')) setNav(false, false);
    });
  }

  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') {
      if (body.classList.contains('nav-open')) setNav(false, true);
      document.querySelectorAll('details.user-menu[open]').forEach(function (menu) {
        menu.removeAttribute('open');
        var summary = menu.querySelector('summary');
        if (summary) summary.focus();
      });
    }
    if (event.key === 'Tab' && body.classList.contains('nav-open') && sidebar) {
      var focusable = Array.prototype.slice.call(
        sidebar.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])')
      ).filter(function (el) { return el.offsetParent !== null; });
      if (!focusable.length) return;
      var first = focusable[0];
      var last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  });

  // Close the user menu on an outside click.
  document.addEventListener('click', function (event) {
    document.querySelectorAll('details.user-menu[open]').forEach(function (menu) {
      if (!menu.contains(event.target)) menu.removeAttribute('open');
    });
  });

  // Selects that send their form as soon as a new value is picked.
  document.querySelectorAll('select[data-auto-submit]').forEach(function (select) {
    select.addEventListener('change', function () {
      if (select.form) select.form.submit();
    });
  });

  // Print buttons on normal pages open the browser print dialog.
  document.querySelectorAll('[data-print]').forEach(function (button) {
    button.addEventListener('click', function () { window.print(); });
  });

  // Flash close buttons.
  document.querySelectorAll('[data-flash-close]').forEach(function (button) {
    button.addEventListener('click', function () {
      var flash = button.closest('.flash');
      if (flash) flash.remove();
    });
  });

  // Count numbers up from zero when a page opens.
  var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var countEls = document.querySelectorAll('.kpi-value, .bar-value, [data-count]');
  if (!reduceMotion && countEls.length) {
    var numberPattern = /\d[\d,]*(?:\.\d+)?/g;
    var formatCount = function (value, original) {
      var decimals = original.indexOf('.') >= 0 ? (original.split('.')[1] || '').length : 0;
      var text = value.toFixed(decimals);
      if (original.indexOf(',') >= 0) {
        var parts = text.split('.');
        parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
        text = parts.join('.');
      }
      return text;
    };
    countEls.forEach(function (el) {
      var originalText = el.textContent;
      var matches = originalText.match(numberPattern);
      if (!matches) return;
      var targets = matches.map(function (item) { return Number(item.replace(/,/g, '')); });
      if (!targets.some(function (value) { return value > 0; })) return;
      var duration = 1500;
      var startTime = null;
      var frame = function (now) {
        if (startTime === null) startTime = now;
        var progress = Math.min(1, (now - startTime) / duration);
        var eased = 1 - Math.pow(1 - progress, 4);
        var index = 0;
        el.textContent = originalText.replace(numberPattern, function () {
          var target = targets[index];
          index += 1;
          return formatCount(target * eased, matches[index - 1]);
        });
        if (progress < 1) window.requestAnimationFrame(frame);
        else el.textContent = originalText;
      };
      window.requestAnimationFrame(frame);
    });
  }

  // Dashboard payment status tabs.
  var dashTabButtons = document.querySelectorAll('[data-dash-tab]');
  if (dashTabButtons.length) {
    var dashPanels = document.querySelectorAll('[data-dash-panel]');
    function showDashTab(name) {
      dashPanels.forEach(function (panel) {
        panel.hidden = panel.getAttribute('data-dash-panel') !== name;
      });
      dashTabButtons.forEach(function (tab) {
        tab.classList.toggle('is-active', tab.getAttribute('data-dash-tab') === name);
      });
    }
    dashTabButtons.forEach(function (tab) {
      tab.addEventListener('click', function () { showDashTab(tab.getAttribute('data-dash-tab')); });
    });
    showDashTab('due');
  }

  // Whole-card and whole-row clicks: property cards, dashboard rows and invoice/receipt rows open their page.
  document.addEventListener('click', function (event) {
    if (event.target.closest('a, button, input, select, textarea, label')) return;
    var target = event.target.closest('.property-card[data-property-href], .dash-row[data-lease-href], tr[data-row-href]');
    if (!target) return;
    var href = target.getAttribute('data-property-href') || target.getAttribute('data-lease-href') || target.getAttribute('data-row-href');
    if (href) window.location.href = href;
  });

  // Confirmations and double-submit protection.
  document.querySelectorAll('form').forEach(function (form) {
    form.addEventListener('submit', function (event) {
      if (form.dataset.confirm) {
        if (!window.confirm(form.dataset.confirm)) {
          event.preventDefault();
          return;
        }
      }
      if (form.dataset.submitOnce) {
        var button = form.querySelector('button[type="submit"]');
        if (button) {
          window.setTimeout(function () {
            button.disabled = true;
            button.setAttribute('aria-busy', 'true');
          }, 0);
        }
      }
    });
  });

  // Lease form: fill rent from the chosen unit, and suggest a billing day.
  var leaseForm = document.getElementById('lease-form');
  if (leaseForm) {
    var unitSelect = leaseForm.querySelector('#unit_id');
    var rentInput = leaseForm.querySelector('#rent_amount');
    var startInput = leaseForm.querySelector('#start_date');
    var billingSelect = leaseForm.querySelector('#billing_day');
    if (unitSelect && rentInput) {
      unitSelect.addEventListener('change', function () {
        var option = unitSelect.options[unitSelect.selectedIndex];
        if (option && option.dataset.rent !== undefined && option.dataset.rent !== '') {
          rentInput.value = Number(option.dataset.rent).toFixed(2);
        }
      });
    }
    if (startInput && billingSelect && leaseForm.dataset.mode === 'create') {
      startInput.addEventListener('change', function () {
        var day = Number(startInput.value.slice(8, 10));
        if (day >= 1) billingSelect.value = String(Math.min(day, 28));
      });
    }
  }

  // Invoice form: preview the lease rent proration as month or lease changes.
  var invoiceForm = document.getElementById('invoice-form');
  if (invoiceForm) {
    var invoiceLease = invoiceForm.querySelector('#lease_id');
    var invoiceMonth = invoiceForm.querySelector('#month');
    var invoiceRent = invoiceForm.querySelector('#rent_amount');
    var invoiceDue = invoiceForm.querySelector('#due_date');
    var invoiceHint = invoiceForm.querySelector('#rent-hint');
    var lastAutoRent = invoiceRent ? invoiceRent.value : '';

    function daysInMonth(month) {
      var parts = month.split('-').map(Number);
      return new Date(Date.UTC(parts[0], parts[1], 0)).getUTCDate();
    }
    function pad2(n) { return String(n).padStart(2, '0'); }

    function applyInvoiceDefaults(force) {
      if (!invoiceLease || !invoiceMonth) return;
      var option = invoiceLease.options[invoiceLease.selectedIndex];
      if (!option || !option.value) return;
      var month = invoiceMonth.value;
      if (!/^\d{4}-\d{2}$/.test(month)) return;
      var start = option.dataset.start || '';
      var end = option.dataset.end || '';
      var monthly = Number(option.dataset.rent || 0);
      var billingDay = Number(option.dataset.billing || 1);
      var first = month + '-01';
      var dim = daysInMonth(month);
      var last = month + '-' + pad2(dim);
      var from = start > first ? start : first;
      var to = end && end < last ? end : last;
      var suggested = 0;
      var partial = false;
      if (from <= to) {
        var activeDays = Math.round((Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)) - 1, Number(to.slice(8, 10))) -
          Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)) - 1, Number(from.slice(8, 10)))) / 86400000) + 1;
        partial = activeDays < dim;
        suggested = Math.round(monthly * (activeDays / dim) * 100) / 100;
      }
      if (invoiceRent && (force || invoiceRent.value === lastAutoRent || invoiceRent.value === '')) {
        invoiceRent.value = suggested.toFixed(2);
        lastAutoRent = invoiceRent.value;
      }
      if (invoiceDue && (force || !invoiceDue.value || invoiceDue.dataset.auto !== 'false')) {
        var dueDay = Math.min(Math.max(billingDay, 1), dim);
        invoiceDue.value = month + '-' + pad2(dueDay);
      }
      if (invoiceHint) {
        if (option.dataset.end && month > option.dataset.end.slice(0, 7)) {
          invoiceHint.textContent = 'This month is after the lease end date. Choose another month.';
        } else if (month < start.slice(0, 7)) {
          invoiceHint.textContent = 'This month is before the lease starts. Choose another month.';
        } else if (partial) {
          invoiceHint.textContent = 'Suggested rent is prorated for ' + activeDays + ' of ' + dim + ' days. Change it if you agreed otherwise.';
        } else {
          invoiceHint.textContent = 'Full month suggested from the lease rent. Add other agreed charges below if needed.';
        }
      }
    }

    if (invoiceLease) invoiceLease.addEventListener('change', function () { applyInvoiceDefaults(true); });
    if (invoiceMonth) invoiceMonth.addEventListener('change', function () { applyInvoiceDefaults(true); });
    if (invoiceDue) invoiceDue.addEventListener('input', function () { invoiceDue.dataset.auto = 'false'; });
    if (invoiceLease) invoiceLease.addEventListener('change', function () {
      if (invoiceDue) delete invoiceDue.dataset.auto;
    });
    applyInvoiceDefaults(false);
  }

  // Maintenance form: show only units that belong to the selected property.
  var maintenanceForm = document.getElementById('maintenance-form');
  if (maintenanceForm) {
    var mProperty = maintenanceForm.querySelector('#property_id');
    var mUnit = maintenanceForm.querySelector('#unit_id');
    function filterMaintenanceUnits(resetSelection) {
      if (!mProperty || !mUnit) return;
      var propertyId = mProperty.value;
      var selected = mUnit.value;
      var selectedStillValid = false;
      Array.prototype.forEach.call(mUnit.options, function (option, index) {
        if (index === 0) return;
        var matches = !propertyId || option.dataset.property === propertyId;
        option.hidden = !matches;
        option.disabled = !matches;
        if (matches && option.value === selected) selectedStillValid = true;
      });
      if (resetSelection || !selectedStillValid) mUnit.value = '';
    }
    mProperty.addEventListener('change', function () { filterMaintenanceUnits(true); });
    filterMaintenanceUnits(false);
  }

  // Team form: owners have all access, so hide the task list for owners.
  var teamForm = document.getElementById('team-form');
  if (teamForm) {
    var teamRole = teamForm.querySelector('[data-role-select]');
    var permissionBlock = teamForm.querySelector('[data-permission-block]');
    var ownerNote = teamForm.querySelector('[data-owner-note]');
    function syncTeamRole() {
      if (!teamRole || !permissionBlock) return;
      var isOwnerRole = teamRole.value === 'owner';
      permissionBlock.hidden = isOwnerRole;
      if (ownerNote) ownerNote.hidden = !isOwnerRole;
    }
    if (teamRole) teamRole.addEventListener('change', syncTeamRole);
    syncTeamRole();
  }

  // Sign-in demo button: fill the demo email and password.
  document.querySelectorAll('[data-demo-fill]').forEach(function (button) {
    button.addEventListener('click', function () {
      var email = document.getElementById('email');
      var password = document.getElementById('password');
      if (email) email.value = button.getAttribute('data-email') || '';
      if (password) password.value = button.getAttribute('data-password') || '';
      var card = button.closest('.auth-card');
      var submit = card ? card.querySelector('button[type="submit"]') : null;
      if (submit) submit.focus();
    });
  });

  // Dark mode toggle. The theme is set early by /js/theme.js.
  var themeToggle = document.querySelector('[data-theme-toggle]');
  function setTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    if (themeToggle) {
      themeToggle.setAttribute('aria-pressed', theme === 'dark' ? 'true' : 'false');
    }
  }
  function currentTheme() {
    return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  }
  setTheme(currentTheme());
  if (themeToggle) {
    themeToggle.addEventListener('click', function () {
      var next = currentTheme() === 'dark' ? 'light' : 'dark';
      setTheme(next);
      try { localStorage.setItem('rent-theme', next); } catch (e) {}
    });
  }

  // Invoices & receipts page: tabs and search.
  var invoicesPage = document.getElementById('inv-search');
  if (invoicesPage) {
    var invTabs = document.querySelectorAll('[data-tab-target]');
    var invPanels = document.querySelectorAll('[data-tab-panel]');
    function showInvTab(name) {
      invPanels.forEach(function (panel) {
        panel.hidden = panel.getAttribute('data-tab-panel') !== name;
      });
      invTabs.forEach(function (tab) {
        tab.classList.toggle('is-active', tab.getAttribute('data-tab-target') === name);
      });
      filterInvRows();
    }
    invTabs.forEach(function (tab) {
      tab.addEventListener('click', function () {
        showInvTab(tab.getAttribute('data-tab-target'));
      });
    });
    function filterInvRows() {
      var q = (invoicesPage.value || '').trim().toLowerCase();
      var panel = Array.prototype.find.call(invPanels, function (p) { return !p.hidden; });
      if (!panel) return;
      var rows = panel.querySelectorAll('tbody tr, .tenant-quick-list li');
      var visible = 0;
      rows.forEach(function (row) {
        var text = (row.getAttribute('data-search') || row.textContent || '').toLowerCase();
        var match = !q || text.indexOf(q) !== -1;
        row.style.display = match ? '' : 'none';
        if (match) visible += 1;
      });
      var empty = panel.querySelector('[data-empty-search]');
      if (empty) empty.hidden = !(q && visible === 0);
    }
    invoicesPage.addEventListener('input', filterInvRows);
    showInvTab('invoices');
  }

  // Payment form: fill amount from the chosen invoice balance.
  var paymentForm = document.getElementById('payment-form');
  if (paymentForm) {
    var payInvoice = paymentForm.querySelector('#invoice_id');
    var payAmount = paymentForm.querySelector('#amount');
    var payHint = paymentForm.querySelector('#balance-hint');
    function applyPaymentBalance(fillAmount) {
      if (!payInvoice) return;
      var option = payInvoice.options[payInvoice.selectedIndex];
      if (option && option.value) {
        if (payAmount && payAmount.dataset.auto !== 'false' && (fillAmount !== false || payAmount.value === '')) {
          payAmount.value = Number(option.dataset.balance || 0).toFixed(2);
          payAmount.dataset.auto = 'auto';
        }
        if (payHint) payHint.textContent = 'Outstanding balance: ' + (option.dataset.balanceLabel || '') + ' · ' + (option.dataset.tenant || '');
      } else if (payHint) {
        payHint.textContent = 'Choose an invoice to see its outstanding balance.';
      }
    }
    if (payInvoice) payInvoice.addEventListener('change', function () { applyPaymentBalance(true); });
    if (payAmount) payAmount.addEventListener('input', function () { payAmount.dataset.auto = 'false'; });
    applyPaymentBalance(false);
  }

  // Reports: reveal one slice of the property circle when it is pointed at.
  var perfBody = document.querySelector('[data-perf]');
  if (perfBody) {
    var perfDonut = perfBody.querySelector('[data-perf-donut]');
    var perfItems = perfBody.querySelectorAll('[data-perf-index]');
    var perfShow = function (index) {
      perfItems.forEach(function (item) {
        item.classList.toggle('is-active', item.getAttribute('data-perf-index') === index);
      });
      if (perfDonut) perfDonut.classList.toggle('is-active', index !== null);
    };
    perfItems.forEach(function (item) {
      var index = item.getAttribute('data-perf-index');
      item.addEventListener('mouseenter', function () { perfShow(index); });
      item.addEventListener('focus', function () { perfShow(index); });
      item.addEventListener('mouseleave', function () { perfShow(null); });
      item.addEventListener('blur', function () { perfShow(null); });
    });
  }

  // Offline support: install the app and switch off server actions when offline.
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('/sw.js').catch(function () {});
    });
  }
  var offlineBanner = document.querySelector('[data-offline-banner]');
  function isOffline() {
    return navigator.onLine === false;
  }
  function syncOfflineState() {
    var offline = isOffline();
    if (offlineBanner) offlineBanner.hidden = !offline;
    document.querySelectorAll('form').forEach(function (form) {
      var method = (form.getAttribute('method') || 'get').toLowerCase();
      if (method !== 'post') return;
      form.querySelectorAll('button[type="submit"], input[type="submit"]').forEach(function (button) {
        if (offline) {
          if (!button.disabled) {
            button.disabled = true;
            button.setAttribute('data-offline-disabled', 'true');
          }
        } else if (button.getAttribute('data-offline-disabled') === 'true') {
          button.disabled = false;
          button.removeAttribute('data-offline-disabled');
        }
      });
    });
  }
  // Block any form send that still starts while offline.
  document.addEventListener('submit', function (event) {
    if (!isOffline()) return;
    event.preventDefault();
    if (offlineBanner && offlineBanner.scrollIntoView) offlineBanner.scrollIntoView({ block: 'center' });
  }, true);
  window.addEventListener('offline', syncOfflineState);
  // Reload the open page when the connection returns, so the data is fresh.
  window.addEventListener('online', function () {
    window.location.reload();
  });
  syncOfflineState();
})();
